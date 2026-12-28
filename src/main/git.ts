// Git worktree / branch operations for agent conversations. Shells out to
// the `git` binary. When the app is launched from Finder its inherited
// PATH is minimal (/usr/bin:/bin only), so we resolve git explicitly from
// common install locations and extend PATH on every spawn.

import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { InitRepoFailure, RemoteKind, WorktreeStatus } from '../shared/types';
import { landedOnBase } from './squashMerged';

export interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function resolveGitBinary(): string {
  const home = os.homedir();
  const candidates =
    process.platform === 'win32'
      ? [
          process.env['ProgramFiles'] ? path.join(process.env['ProgramFiles'], 'Git', 'cmd', 'git.exe') : '',
          process.env['ProgramFiles'] ? path.join(process.env['ProgramFiles'], 'Git', 'bin', 'git.exe') : '',
          process.env['ProgramFiles(x86)']
            ? path.join(process.env['ProgramFiles(x86)'], 'Git', 'cmd', 'git.exe')
            : '',
          process.env['LOCALAPPDATA']
            ? path.join(process.env['LOCALAPPDATA'], 'Programs', 'Git', 'cmd', 'git.exe')
            : '',
          path.join(home, 'scoop', 'apps', 'git', 'current', 'cmd', 'git.exe'),
          path.join(home, 'AppData', 'Local', 'Programs', 'Git', 'cmd', 'git.exe'),
          'C:\\ProgramData\\chocolatey\\bin\\git.exe',
          'C:\\Program Files\\Git\\cmd\\git.exe',
          'C:\\Program Files\\Git\\bin\\git.exe',
        ]
      : [
          '/opt/homebrew/bin/git',
          '/usr/local/bin/git',
          '/usr/bin/git',
          `${home}/.local/bin/git`,
        ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return 'git';
}

export function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const home = os.homedir();
  const extras =
    process.platform === 'win32'
      ? [
          process.env['ProgramFiles'] ? path.join(process.env['ProgramFiles'], 'Git', 'cmd') : '',
          process.env['ProgramFiles'] ? path.join(process.env['ProgramFiles'], 'Git', 'bin') : '',
          process.env['ProgramFiles(x86)']
            ? path.join(process.env['ProgramFiles(x86)'], 'Git', 'cmd')
            : '',
          process.env['LOCALAPPDATA'] ? path.join(process.env['LOCALAPPDATA'], 'Programs', 'Git', 'cmd') : '',
          'C:\\ProgramData\\chocolatey\\bin',
          path.join(home, 'scoop', 'shims'),
          path.join(home, 'AppData', 'Roaming', 'npm'),
        ]
      : [
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
          `${home}/.local/bin`,
        ];
  const current = env.PATH ?? '';
  env.PATH = [...extras, ...current.split(path.delimiter)].filter(Boolean).join(path.delimiter);
  return env;
}

/// ── Is git actually usable here? ────────────────────────────────────────
///
/// `resolveGitBinary` answers "which path do we spawn", NOT "does git work".
/// On macOS those differ: `/usr/bin/git` exists on a machine that has never
/// installed the Xcode Command Line Tools, as a stub whose only behaviour is
/// to pop the system "install developer tools" dialog and exit non-zero. A
/// path-existence check therefore reports a working git on exactly the
/// machine that has none, and the first thing that touches git surprises the
/// user with an OS modal Overcli never asked for.
///
/// So we ask `xcode-select -p` FIRST on that path — it is the one question
/// that distinguishes stub from real without running the stub.
export type GitAvailability =
  | { state: 'ok'; version: string }
  /// macOS with the CLT stub: git is one confirmation dialog away.
  | { state: 'needs-xcode-tools' }
  /// No git binary at all, or one that will not run.
  | { state: 'missing' };

/// The shell line that installs git, or null on a platform where there is no
/// single right answer (Linux: the distro's package manager owns this).
export function gitInstallCommand(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'darwin') return 'xcode-select --install';
  // No `&&`, `;` or `$` — `runInTerminal` refuses shell metacharacters.
  if (platform === 'win32') return 'winget install --id Git.Git -e --source winget';
  return null;
}

/// Probe core, with both spawns injected so tests never depend on whether
/// the machine running them happens to have git.
export async function probeGitAvailability(deps: {
  platform: NodeJS.Platform;
  resolvedBinary: () => string;
  xcodeSelectPath: () => Promise<number>;
  gitVersion: () => Promise<GitResult>;
}): Promise<GitAvailability> {
  const stubbed = deps.platform === 'darwin' && deps.resolvedBinary() === '/usr/bin/git';
  if (stubbed && (await deps.xcodeSelectPath()) !== 0) return { state: 'needs-xcode-tools' };
  const res = await deps.gitVersion();
  if (res.exitCode === 0 && res.stdout.trim()) return { state: 'ok', version: res.stdout.trim() };
  // Belt and braces: if the stub ran anyway (a race with an uninstall, or a
  // candidate ordering we did not predict), it says so in stderr.
  // The stub's complaint comes out of `xcrun` and talks about a "developer
  // path" as often as "developer tools" — match the family, not one phrasing.
  if (deps.platform === 'darwin' && /xcode|xcrun|developer (tools|path)/i.test(res.stderr)) {
    return { state: 'needs-xcode-tools' };
  }
  return { state: 'missing' };
}

function xcodeSelectPath(): Promise<number> {
  return new Promise((resolve) => {
    execFile('/usr/bin/xcode-select', ['-p'], { env: gitEnv() }, (error) => {
      resolve(error ? 1 : 0);
    });
  });
}

/// Memoised: this runs on every everyday-project boundary, and the answer
/// only changes when the user installs something. `refresh` is for exactly
/// that moment — the install flow re-asks rather than trusting the cache it
/// just invalidated.
let availabilityCache: GitAvailability | null = null;

export async function gitAvailability(opts?: { refresh?: boolean }): Promise<GitAvailability> {
  if (availabilityCache && !opts?.refresh) return availabilityCache;
  availabilityCache = await probeGitAvailability({
    platform: process.platform,
    resolvedBinary: resolveGitBinary,
    xcodeSelectPath,
    // `--version` needs a cwd that exists, not a repo.
    gitVersion: () => runGitAsync(['--version'], os.homedir()),
  });
  return availabilityCache;
}

/// Drop the memoised answer without asking a new question. The install flow
/// uses this: the Terminal window it just opened will finish minutes later,
/// so re-probing NOW would only cache the same "missing" for the rest of the
/// session. Forgetting means the next surface that cares asks again.
export function forgetGitAvailability(): void {
  availabilityCache = null;
}

/// Plain-language version of the same fact, for anything user-facing.
export function gitMissingMessage(state: GitAvailability['state']): string {
  if (state === 'needs-xcode-tools') {
    return "Saving versions needs Git, which comes with Apple's command line tools. They aren't installed yet.";
  }
  if (state === 'missing') return 'Saving versions needs Git, which isn’t installed on this computer.';
  return '';
}

/// Git's ref rules permit a branch literally named `--output=/path`, and a
/// clone/fetch carries such a ref over verbatim from a hostile remote. Every
/// consumer below interpolates the base branch into a `git diff <base>` argv,
/// where git would parse it as an option — `--output=` alone is an
/// arbitrary-file-truncate primitive. Refuse to hand a leading-dash ref to
/// callers at the two points where refs enter from the repo.
export function isSafeRefName(name: string): boolean {
  return name.length > 0 && !name.startsWith('-');
}

/// `refs/remotes/origin/HEAD` points at e.g. `refs/remotes/origin/release/2`;
/// the default branch is everything after the remote, slashes and all.
function originHeadBranch(symbolicRefStdout: string): string | null {
  const name = symbolicRefStdout.trim().replace(/^refs\/remotes\/origin\//, '');
  return name && isSafeRefName(name) ? name : null;
}

/// The repo's default branch: what new agents, flows and team tasks fork
/// from, and what "has this landed?" checks compare against. origin/HEAD →
/// main → master (local or on origin). Never the branch the main checkout
/// happens to be on: a checkout left on someone's feature branch would hand
/// that branch's commits to every new worktree, and its PR would carry them.
/// The current branch is only a last resort, for a repo with no
/// main/master and no origin/HEAD.
export function detectBaseBranch(projectPath: string): string {
  const head = runGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], projectPath);
  if (head.exitCode === 0) {
    const name = originHeadBranch(head.stdout);
    if (name) return name;
  }
  for (const name of ['main', 'master']) {
    for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
      if (runGit(['rev-parse', '--verify', '--quiet', ref], projectPath).exitCode === 0) return name;
    }
  }
  const current = runGit(['branch', '--show-current'], projectPath);
  if (current.exitCode === 0) {
    const trimmed = current.stdout.trim();
    if (isSafeRefName(trimmed)) return trimmed;
  }
  return 'main';
}

export function listBaseBranches(projectPath: string): string[] {
  const branches: string[] = [];
  const seen = new Set<string>();
  const push = (name: string) => {
    const trimmed = name.trim();
    if (!isSafeRefName(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    branches.push(trimmed);
  };

  const local = runGit(
    ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads'],
    projectPath,
  );
  if (local.exitCode === 0) {
    local.stdout.split(/\r?\n/).forEach(push);
  }

  const remote = runGit(
    ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/remotes'],
    projectPath,
  );
  if (remote.exitCode === 0) {
    for (const ref of remote.stdout.split(/\r?\n/)) {
      const trimmed = ref.trim();
      if (!trimmed || trimmed === 'origin' || trimmed.endsWith('/HEAD')) continue;
      push(trimmed);
      if (trimmed.startsWith('origin/')) push(trimmed.slice('origin/'.length));
    }
  }

  const detected = detectBaseBranch(projectPath);
  if (resolveBaseBranchStartPoint(projectPath, detected)) {
    branches.unshift(detected);
    return branches.filter((branch, index, list) => list.indexOf(branch) === index);
  }

  return branches;
}

/// Fetch-then-list sibling of `listBaseBranches`.
///
/// `listBaseBranches` only reads refs that are already in the local repo, so
/// a branch pushed from somewhere else — a PR opened on another machine, a
/// teammate's branch, an agent that pushed from its own worktree — stays
/// invisible in the branch pickers until the user runs `git fetch` by hand.
/// The review worktree already fetches at creation time; this does the same
/// one step earlier so the branch is actually pickable.
///
/// Async on purpose: `listBaseBranches` uses `spawnSync`, which is fine for
/// sub-millisecond ref reads but would freeze the whole main process for the
/// length of a network fetch. Fetch failures (offline, no credentials, dead
/// remote) are non-fatal — we fall through to whatever refs are local.
export async function listBaseBranchesFresh(projectPath: string): Promise<string[]> {
  const inRepo = await runGitAsync(['rev-parse', '--is-inside-work-tree'], projectPath);
  if (inRepo.exitCode !== 0) return [];
  const hasOrigin = await runGitAsync(['remote', 'get-url', 'origin'], projectPath);
  if (hasOrigin.exitCode === 0) {
    await runGitAsync(
      ['fetch', 'origin', '--prune'],
      projectPath,
      { GIT_TERMINAL_PROMPT: '0' },
      FETCH_TIMEOUT_MS,
    );
  }
  return listBaseBranches(projectPath);
}

/// A branch picker shouldn't sit on a spinner because a remote is
/// unreachable; past this we show whatever refs we already have.
const FETCH_TIMEOUT_MS = 20_000;

function resolveBaseBranchStartPoint(projectPath: string, baseBranch: string): string | null {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (name: string) => {
    const trimmed = name.trim();
    if (!isSafeRefName(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  push(baseBranch);
  push(`refs/heads/${baseBranch}`);
  push(`origin/${baseBranch}`);
  push(`refs/remotes/${baseBranch}`);
  push(`refs/remotes/origin/${baseBranch}`);

  for (const candidate of candidates) {
    const ref = runGit(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], projectPath);
    if (ref.exitCode === 0) return candidate;
  }
  return null;
}

/// The commit a "what did this branch add?" diff should start from.
///
/// Callers used to diff straight against the fork point captured when the
/// worktree was minted (`baselineCommit`). That is exact on the day of the
/// run and wrong forever after: once the branch takes upstream in — a pull,
/// a merge, a rebase — `git diff <forkPoint>` reports every upstream commit
/// as part of this branch's work. A run whose PR had already landed showed
/// 199 changed files, all of them other people's merges.
///
/// So resolve it live: find the base branch and start from
/// `merge-base(base, HEAD)` — the point where this branch actually diverges
/// from what's upstream. Merging upstream INTO the branch doesn't push that
/// point past the branch's own commits (they still aren't in base), so
/// in-flight work survives; once the work lands in base, the diff correctly
/// collapses to nothing.
///
/// Remote-tracking refs beat local ones — a local `master` nobody has
/// fetched in a week reports stale extra files. We never fetch here; this
/// sits behind a render path.
///
/// `fallbackCommit` (the old frozen baseline) is both the last resort and a
/// floor: when the resolved merge-base is OLDER than it, keep the baseline.
/// That covers a worktree forked from another feature branch, where
/// `merge-base(master, HEAD)` reaches back past the parent branch's work and
/// would drag all of it into the diff.
export async function resolveDiffBase(args: {
  cwd: string;
  preferredBranch?: string | null;
  fallbackCommit?: string | null;
}): Promise<{ commit: string; ref: string | null }> {
  const { cwd } = args;
  // Normalise the baseline to a full sha up front, and drop it if the
  // commit is gone — a rebase orphans it and a later gc reaps it, after
  // which every diff against it fails with `bad object`.
  let fallback: string | null = null;
  if (cwd && args.fallbackCommit && isSafeRefName(args.fallbackCommit)) {
    const res = await runGitAsync(
      ['rev-parse', '--verify', '--quiet', `${args.fallbackCommit}^{commit}`],
      cwd,
    );
    if (res.exitCode === 0) fallback = res.stdout.trim() || null;
  }
  if (!cwd) return { commit: fallback ?? 'HEAD', ref: null };

  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (name: string | null | undefined) => {
    const trimmed = (name ?? '').trim();
    if (!trimmed || !isSafeRefName(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };
  /// Try a branch name in its remote-tracking form first, then local.
  /// Vet the RAW name, not just the forms we derive from it — `origin/`
  /// prefixing would otherwise launder a hostile `--output=…` branch into
  /// a token that passes `isSafeRefName`.
  const pushBranch = (name: string | null | undefined) => {
    const trimmed = (name ?? '').trim();
    if (!trimmed || !isSafeRefName(trimmed)) return;
    if (trimmed.startsWith('origin/')) {
      push(trimmed);
      push(trimmed.slice('origin/'.length));
      return;
    }
    push(`origin/${trimmed}`);
    push(trimmed);
  };

  pushBranch(args.preferredBranch);
  // origin/HEAD names the remote's default branch. Only set by clone, and
  // routinely missing, hence the explicit main/master sweep after it.
  const head = await runGitAsync(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], cwd);
  if (head.exitCode === 0) push(head.stdout.trim());
  pushBranch('main');
  pushBranch('master');

  for (const ref of candidates) {
    const mb = await runGitAsync(['merge-base', ref, 'HEAD'], cwd);
    if (mb.exitCode !== 0) continue;
    const commit = mb.stdout.trim();
    if (!commit) continue;
    if (fallback && commit !== fallback) {
      // `--is-ancestor A B` exits 0 when A is an ancestor of B, i.e. here
      // when the merge-base is older than the frozen baseline.
      const older = await runGitAsync(['merge-base', '--is-ancestor', commit, fallback], cwd);
      if (older.exitCode === 0) return { commit: fallback, ref: null };
    }
    return { commit, ref };
  }
  return { commit: fallback ?? 'HEAD', ref: null };
}

/// Callers have historically passed EITHER a branch name or a frozen
/// baseline sha through the same `baseBranch` slot. Split them into the two
/// roles `resolveDiffBase` distinguishes — a sha handed over as a "branch"
/// would merge-base to itself and silently reinstate the stale-baseline bug.
/// A branch whose name happens to be all hex is misread as a sha here; it
/// still resolves as a commit-ish, so the diff is right either way.
function splitBaseArg(
  base: string | null | undefined,
  baselineCommit?: string | null,
): { preferredBranch: string | null; fallbackCommit: string | null } {
  const trimmed = (base ?? '').trim();
  const isSha = /^[0-9a-f]{7,40}$/i.test(trimmed);
  return {
    preferredBranch: isSha ? null : trimmed || null,
    fallbackCommit: baselineCommit ?? (isSha ? trimmed : null),
  };
}

export function runGit(args: string[], cwd: string, extraEnv?: NodeJS.ProcessEnv): GitResult {
  const bin = resolveGitBinary();
  const res = spawnSync(bin, args, {
    cwd,
    encoding: 'utf-8',
    env: extraEnv ? { ...gitEnv(), ...extraEnv } : gitEnv(),
  });
  if (res.error) {
    return { stdout: '', stderr: res.error.message, exitCode: -1 };
  }
  return {
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    exitCode: res.status ?? -1,
  };
}

/// Async sibling of `runGit`. `runGit` uses `spawnSync`, which blocks the
/// single main-process thread for the whole git invocation — fine for the
/// fast metadata reads (`rev-parse`, `branch --show-current`) most callers
/// do, but `git worktree add` checks out the entire working tree and can
/// take seconds on a large repo. Run on the synchronous path it froze the
/// app: history loads, watch ticks, and the UI all sit behind it in the
/// event-loop queue. The flow-launch worktree path uses this async runner so
/// that work yields to the event loop instead of stalling everything.
export function runGitAsync(
  args: string[],
  cwd: string,
  extraEnv?: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Promise<GitResult> {
  const bin = resolveGitBinary();
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        cwd,
        encoding: 'utf-8',
        env: extraEnv ? { ...gitEnv(), ...extraEnv } : gitEnv(),
        // `git worktree add` is quiet, but guard against a verbose subcommand
        // overflowing the default 1 MB pipe buffer and erroring spuriously.
        maxBuffer: 64 * 1024 * 1024,
        // Network commands (`fetch`) can hang on a dead remote or a
        // credential helper that never answers. Callers that talk to a
        // remote pass a bound; local metadata reads leave it unset.
        ...(timeoutMs ? { timeout: timeoutMs } : {}),
      },
      (error, stdout, stderr) => {
        // execFile sets `error` on non-zero exit (with numeric `error.code`)
        // AND on spawn failure (with a string `error.code` like 'ENOENT').
        // Distinguish: a numeric code is the real git exit status; anything
        // else is a launch failure we report as -1, mirroring runGit.
        const code =
          error && typeof (error as NodeJS.ErrnoException).code === 'number'
            ? ((error as unknown as { code: number }).code)
            : error
              ? -1
              : 0;
        const spawnErr = error && typeof (error as NodeJS.ErrnoException).code !== 'number'
          ? error.message
          : '';
        resolve({ stdout: stdout ?? '', stderr: (stderr || spawnErr) ?? '', exitCode: code });
      },
    );
  });
}

/// Async sibling of `detectBaseBranch` — same fallback chain, non-blocking
/// git. Used by the flow-launch worktree path.
export async function detectBaseBranchAsync(projectPath: string): Promise<string> {
  const head = await runGitAsync(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], projectPath);
  if (head.exitCode === 0) {
    const name = originHeadBranch(head.stdout);
    if (name) return name;
  }
  for (const name of ['main', 'master']) {
    for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
      if ((await runGitAsync(['rev-parse', '--verify', '--quiet', ref], projectPath)).exitCode === 0) {
        return name;
      }
    }
  }
  const current = await runGitAsync(['branch', '--show-current'], projectPath);
  if (current.exitCode === 0) {
    const trimmed = current.stdout.trim();
    if (isSafeRefName(trimmed)) return trimmed;
  }
  return 'main';
}

/// Bring `origin/<branch>` up to date before forking from it. Bounded and
/// non-fatal: offline or no credentials just means we fork from what's here.
async function refreshRemoteBranch(projectPath: string, branch: string): Promise<void> {
  if ((await runGitAsync(['remote', 'get-url', 'origin'], projectPath)).exitCode !== 0) return;
  await runGitAsync(
    ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`],
    projectPath,
    { GIT_TERMINAL_PROMPT: '0' },
    FETCH_TIMEOUT_MS,
  );
}

/// Does `baseBranch` resolve to a commit in this repo? Lets a caller that
/// forks SEVERAL repos off one shared name (a workspace run) find out which
/// members actually have it, instead of learning per-repo by way of a failed
/// `git worktree add`.
export async function baseBranchExistsAsync(
  projectPath: string,
  baseBranch: string,
): Promise<boolean> {
  return (await resolveBaseBranchStartPointAsync(projectPath, baseBranch)) !== null;
}

async function resolveBaseBranchStartPointAsync(
  projectPath: string,
  baseBranch: string,
  preferRemote = false,
): Promise<string | null> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (name: string) => {
    const trimmed = name.trim();
    if (!isSafeRefName(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };
  if (preferRemote) push(`refs/remotes/origin/${baseBranch}`);
  push(baseBranch);
  push(`refs/heads/${baseBranch}`);
  push(`origin/${baseBranch}`);
  push(`refs/remotes/${baseBranch}`);
  push(`refs/remotes/origin/${baseBranch}`);
  for (const candidate of candidates) {
    const ref = await runGitAsync(
      ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`],
      projectPath,
    );
    if (ref.exitCode === 0) return candidate;
  }
  return null;
}

function runGitWithEnv(args: string[], cwd: string, env: NodeJS.ProcessEnv): GitResult {
  const res = spawnSync(resolveGitBinary(), args, { cwd, encoding: 'utf-8', env: { ...env, GIT_TERMINAL_PROMPT: '0' } });
  if (res.error) return { stdout: '', stderr: res.error.message, exitCode: -1 };
  return { stdout: res.stdout ?? '', stderr: res.stderr ?? '', exitCode: res.status ?? -1 };
}

function runGitNoPrompt(args: string[], cwd: string): GitResult {
  const bin = resolveGitBinary();
  const res = spawnSync(bin, args, {
    cwd,
    encoding: 'utf-8',
    env: { ...gitEnv(), GIT_TERMINAL_PROMPT: '0' },
  });
  if (res.error) {
    return { stdout: '', stderr: res.error.message, exitCode: -1 };
  }
  return {
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    exitCode: res.status ?? -1,
  };
}

function gitPathExists(cwd: string, relPath: string): boolean {
  const res = runGit(['rev-parse', '--git-path', relPath], cwd);
  return res.exitCode === 0 && !!res.stdout.trim() && fs.existsSync(res.stdout.trim());
}

export interface CreateWorktreeArgs {
  projectPath: string;
  agentName: string;
  baseBranch: string;
  branchPrefix: string;
  /// Start from `origin/<baseBranch>` when there is one, ahead of a local
  /// branch of that name. A run continuing a pushed branch wants what origin
  /// has: a local copy left behind by an earlier run can be commits short,
  /// and work built on it can't be added to the branch it continues.
  preferRemote?: boolean;
}

function numberedWorktreeName(base: string, ordinal: number): string {
  return ordinal === 1 ? base : `${base}-${ordinal}`;
}

/// Resolve a requested human-readable name to a free worktree path AND
/// branch. A prompt-derived agent name is intentionally repeatable, so an
/// older agent (or a preserved orphan directory) must make the new one
/// `name-2`, not turn an internal storage collision into a user-facing error.
function availableWorktreeIdentity(
  projectPath: string,
  root: string,
  requestedName: string,
  branchPrefix: string,
): { worktreePath: string; branchName: string } {
  for (let ordinal = 1; ; ordinal += 1) {
    const name = numberedWorktreeName(requestedName, ordinal);
    const worktreePath = path.join(root, name);
    const branchName = `${branchPrefix}${name}`;
    if (fs.existsSync(worktreePath)) continue;
    if (runGit(['rev-parse', '--verify', branchName], projectPath).exitCode === 0) continue;
    return { worktreePath, branchName };
  }
}

async function availableWorktreeIdentityAsync(
  projectPath: string,
  root: string,
  requestedName: string,
  branchPrefix: string,
): Promise<{ worktreePath: string; branchName: string }> {
  for (let ordinal = 1; ; ordinal += 1) {
    const name = numberedWorktreeName(requestedName, ordinal);
    const worktreePath = path.join(root, name);
    const branchName = `${branchPrefix}${name}`;
    if (fs.existsSync(worktreePath)) continue;
    if ((await runGitAsync(['rev-parse', '--verify', branchName], projectPath)).exitCode === 0) {
      continue;
    }
    return { worktreePath, branchName };
  }
}

/// Creates `~/.overcli/worktrees/<project-slug>/<agent-name>/` with a new
/// branch off `baseBranch`. Matches the layout the Swift app used so a
/// user migrating between builds reuses the same on-disk worktrees.
export function createWorktree(
  args: CreateWorktreeArgs,
): { ok: true; worktreePath: string; branchName: string } | { ok: false; error: string } {
  // Sanity: the project dir must itself be a git repo.
  const repoCheck = runGit(['rev-parse', '--is-inside-work-tree'], args.projectPath);
  if (repoCheck.exitCode !== 0) {
    return {
      ok: false,
      error: `${args.projectPath} isn't a git repo. Initialize one (\`git init\`) or pick a different project.`,
    };
  }
  // Verify the base branch exists so we give a clear error instead of
  // git's cryptic "invalid reference" output.
  const startPoint = resolveBaseBranchStartPoint(args.projectPath, args.baseBranch);
  if (!startPoint) {
    return {
      ok: false,
      error: `Base branch "${args.baseBranch}" doesn't exist in ${args.projectPath}. Pick one that does (e.g. main).`,
    };
  }

  const slug = path.basename(args.projectPath);
  const root = path.join(os.homedir(), '.overcli', 'worktrees', slug);
  fs.mkdirSync(root, { recursive: true });
  const { worktreePath, branchName } = availableWorktreeIdentity(
    args.projectPath,
    root,
    args.agentName,
    args.branchPrefix,
  );

  const gitArgs = ['worktree', 'add', '-b', branchName, worktreePath, startPoint];
  const res = runGit(gitArgs, args.projectPath);
  if (res.exitCode !== 0) {
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || `git exited with ${res.exitCode}`,
    };
  }
  return { ok: true, worktreePath, branchName };
}

/// Async sibling of `createWorktree`. Same behaviour and validation, but the
/// git invocations — most importantly the potentially-slow `git worktree
/// add` (a full working-tree checkout) — run via `runGitAsync` so launching
/// a flow into a worktree no longer freezes the whole app. The local
/// filesystem checks (`mkdirSync`/`existsSync`) stay synchronous; they're
/// instant and not the bottleneck.
export async function createWorktreeAsync(
  args: CreateWorktreeArgs,
): Promise<{ ok: true; worktreePath: string; branchName: string } | { ok: false; error: string }> {
  const repoCheck = await runGitAsync(['rev-parse', '--is-inside-work-tree'], args.projectPath);
  if (repoCheck.exitCode !== 0) {
    return {
      ok: false,
      error: `${args.projectPath} isn't a git repo. Initialize one (\`git init\`) or pick a different project.`,
    };
  }
  // Forking from the default branch means forking from what origin has:
  // a local master nobody has pulled in a week would put a week of other
  // people's commits into the new branch's PR.
  const isDefault = args.baseBranch === (await detectBaseBranchAsync(args.projectPath));
  if (isDefault) await refreshRemoteBranch(args.projectPath, args.baseBranch);
  const startPoint = await resolveBaseBranchStartPointAsync(
    args.projectPath,
    args.baseBranch,
    args.preferRemote === true || isDefault,
  );
  if (!startPoint) {
    return {
      ok: false,
      error: `Base branch "${args.baseBranch}" doesn't exist in ${args.projectPath}. Pick one that does (e.g. main).`,
    };
  }

  const slug = path.basename(args.projectPath);
  const root = path.join(os.homedir(), '.overcli', 'worktrees', slug);
  fs.mkdirSync(root, { recursive: true });
  const { worktreePath, branchName } = await availableWorktreeIdentityAsync(
    args.projectPath,
    root,
    args.agentName,
    args.branchPrefix,
  );

  const gitArgs = ['worktree', 'add', '-b', branchName, worktreePath, startPoint];
  const res = await runGitAsync(gitArgs, args.projectPath);
  if (res.exitCode !== 0) {
    return {
      ok: false,
      error: res.stderr.trim() || res.stdout.trim() || `git exited with ${res.exitCode}`,
    };
  }
  return { ok: true, worktreePath, branchName };
}

/// Ceiling on a folder Overcli will start a history for. Text documents are
/// orders of magnitude below it.
export const MAX_INIT_BYTES = 500 * 1024 * 1024;

/// Total bytes under a folder, ignoring the usual heavy directories. Used
/// only as a guard, so an unreadable subtree counts as zero rather than
/// failing the whole operation.
function folderSizeBytes(root: string, depth = 0): number {
  if (depth > 12) return 0;
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      total += folderSizeBytes(full, depth + 1);
    } else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // Vanished mid-walk; nothing to account for.
      }
    }
  }
  return total;
}

const DEFAULT_GITIGNORE = ['.DS_Store', 'Thumbs.db', '~$*', '*.tmp', 'node_modules/', ''].join('\n');

export type InitRepoResult =
  | { ok: true; branch: string }
  | { ok: false; reason: InitRepoFailure; error: string };

/// Prepare a plain folder so Overcli can undo what it changes. Async because
/// `git add -A` on a documents folder can take seconds, and `runGit` is
/// spawnSync — the same reason `createWorktreeAsync` exists.
export async function initRepo(
  args: { projectPath: string },
): Promise<InitRepoResult> {
  const cwd = args.projectPath;
  if (!fs.existsSync(cwd)) {
    return { ok: false, reason: 'no-folder', error: `${cwd} does not exist.` };
  }
  // Ask before spawning anything: on macOS the failure we would otherwise
  // get back is a system dialog, not a string we can put in the UI.
  const available = await gitAvailability();
  if (available.state !== 'ok') {
    return {
      ok: false,
      reason: available.state === 'needs-xcode-tools' ? 'needs-xcode-tools' : 'no-git',
      error: gitMissingMessage(available.state),
    };
  }
  const already = await runGitAsync(['rev-parse', '--is-inside-work-tree'], cwd);
  if (already.exitCode === 0 && already.stdout.trim() === 'true') {
    return { ok: false, reason: 'already-tracked', error: `${cwd} already has a history.` };
  }
  // Guard BEFORE `git init`: everything here becomes a permanent blob, and
  // git can never reclaim it. A documents folder is nowhere near this; a
  // folder of video is, and "Turn on history" would silently double it.
  const bytes = folderSizeBytes(cwd);
  if (bytes > MAX_INIT_BYTES) {
    return {
      ok: false,
      reason: 'too-large',
      error:
        `This folder holds ${Math.round(bytes / 1024 / 1024)} MB. Keeping a history of it would ` +
        'roughly double that on disk, so Overcli has left it alone.',
    };
  }
  const init = await runGitAsync(['init'], cwd);
  if (init.exitCode !== 0) {
    return { ok: false, reason: 'failed', error: init.stderr.trim() || init.stdout.trim() };
  }
  await runGitAsync(['symbolic-ref', 'HEAD', 'refs/heads/main'], cwd);
  const ignorePath = path.join(cwd, '.gitignore');
  if (!fs.existsSync(ignorePath)) fs.writeFileSync(ignorePath, DEFAULT_GITIGNORE, 'utf-8');
  const add = await runGitAsync(['add', '-A'], cwd);
  if (add.exitCode !== 0) {
    return { ok: false, reason: 'failed', error: add.stderr.trim() || add.stdout.trim() };
  }
  const email = await runGitAsync(['config', 'user.email'], cwd);
  const identity = email.stdout.trim()
    ? []
    : ['-c', 'user.name=Overcli', '-c', 'user.email=overcli@localhost'];
  const commit = await runGitAsync(
    [...identity, 'commit', '--allow-empty', '-m', 'Starting point'], cwd,
  );
  if (commit.exitCode !== 0) {
    return { ok: false, reason: 'failed', error: commit.stderr.trim() || commit.stdout.trim() };
  }
  return { ok: true, branch: 'main' };
}

export async function removeRepoHistory(
  args: { projectPath: string },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const gitDir = path.join(args.projectPath, '.git');
  if (!fs.existsSync(gitDir)) return { ok: false, error: 'No history to remove.' };
  const top = await runGitAsync(['rev-parse', '--show-toplevel'], args.projectPath);
  if (top.exitCode !== 0 || fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(args.projectPath)) {
    return { ok: false, error: 'Refused: this folder is inside a larger repository.' };
  }
  try {
    fs.rmSync(gitDir, { recursive: true, force: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/// Async sibling of `commitAll`. Checkpoints fire on ordinary editing, so
/// they must never block the main thread the way `runGit` does.
export async function commitAllAsync(
  args: { cwd: string; message: string },
): Promise<{ ok: true; sha: string } | { ok: false; error: string; nothingToCommit?: boolean }> {
  const message = args.message.trim();
  if (!message) return { ok: false, error: 'Commit message is empty.' };
  const repoCheck = await runGitAsync(['rev-parse', '--is-inside-work-tree'], args.cwd);
  if (repoCheck.exitCode !== 0 || repoCheck.stdout.trim() !== 'true') {
    return { ok: false, error: `${args.cwd} isn't a git working tree.` };
  }
  const status = await runGitAsync(['status', '--porcelain'], args.cwd);
  if (status.exitCode !== 0) {
    return { ok: false, error: status.stderr.trim() || status.stdout.trim() };
  }
  // Nothing changed is the common case for a periodic checkpoint, and it is
  // not an error — the caller just shouldn't log it as one.
  if (!status.stdout.trim()) return { ok: false, error: 'Nothing to save.', nothingToCommit: true };
  const add = await runGitAsync(['add', '-A'], args.cwd);
  if (add.exitCode !== 0) return { ok: false, error: add.stderr.trim() || add.stdout.trim() };
  const email = await runGitAsync(['config', 'user.email'], args.cwd);
  const identity = email.stdout.trim()
    ? []
    : ['-c', 'user.name=Overcli', '-c', 'user.email=overcli@localhost'];
  const commit = await runGitAsync([...identity, 'commit', '-m', message], args.cwd);
  if (commit.exitCode !== 0) {
    return { ok: false, error: commit.stderr.trim() || commit.stdout.trim() };
  }
  const sha = await runGitAsync(['rev-parse', 'HEAD'], args.cwd);
  return { ok: true, sha: sha.stdout.trim() };
}

/// Record + field separators for the log format below. ASCII 30/31 exist for
/// exactly this and cannot appear in a commit subject or a path.
const LOG_RECORD_SEP = '\x1e';
const LOG_FIELD_SEP = '\x1f';

/// `--numstat` renders a rename inline rather than as two paths:
/// `old.md => new.md`, or `dir/{old => new}/f.md` when only part of the path
/// moved. Either form must resolve to the file that exists NOW — the raw
/// string is not a path, so `git show -- <it>` returns nothing and opening it
/// fails.
export function resolveNumstatPath(raw: string): string {
  const braced = raw.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (braced) {
    const [, prefix, , to, suffix] = braced;
    return `${prefix}${to}${suffix}`.replace(/\/{2,}/g, '/');
  }
  const arrow = raw.indexOf(' => ');
  return arrow >= 0 ? raw.slice(arrow + 4) : raw;
}

export interface ProjectVersionFile {
  path: string;
  additions: number;
  deletions: number;
  /// `--numstat` reports `-` for both counts on a binary, which is how we
  /// know not to offer a line diff for it.
  binary: boolean;
}

export interface ProjectVersion {
  sha: string;
  /// ISO 8601, author date.
  at: string;
  subject: string;
  files: ProjectVersionFile[];
}

/// Newest-first list of versions, with the files each one touched. Parsed
/// from a single `git log` rather than one call per commit.
export async function readProjectLog(
  args: { cwd: string; limit?: number },
): Promise<{ ok: true; versions: ProjectVersion[] } | { ok: false; error: string }> {
  const res = await runGitAsync(
    [
      // Without this a `Résumé.md` comes back as `"R\303\251sum\303\251.md"`,
      // which is then shown as the filename, returns nothing from `git show
      // -- <it>`, and never matches a document extension.
      '-c',
      'core.quotePath=false',
      'log',
      `-n${args.limit ?? 50}`,
      `--format=${LOG_RECORD_SEP}%H${LOG_FIELD_SEP}%aI${LOG_FIELD_SEP}%s`,
      // numstat, not name-only: a version row that cannot say how much moved
      // is barely more use than the commit subject on its own.
      '--numstat',
    ],
    args.cwd,
  );
  if (res.exitCode !== 0) {
    return { ok: false, error: res.stderr.trim() || res.stdout.trim() };
  }
  const versions: ProjectVersion[] = [];
  for (const record of res.stdout.split(LOG_RECORD_SEP)) {
    if (!record.trim()) continue;
    const [header, ...rest] = record.split(/\r?\n/);
    const [sha, at, ...subjectParts] = header.split(LOG_FIELD_SEP);
    if (!sha) continue;
    versions.push({
      sha,
      at: at ?? '',
      subject: subjectParts.join(LOG_FIELD_SEP),
      files: rest
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const [added, deleted, ...pathParts] = line.split('\t');
          const binary = added === '-' || deleted === '-';
          return {
            path: resolveNumstatPath(pathParts.join('\t')),
            additions: binary ? 0 : Number(added) || 0,
            deletions: binary ? 0 : Number(deleted) || 0,
            binary,
          };
        })
        .filter((f) => f.path),
    });
  }
  return { ok: true, versions };
}

/// The patch a single version introduced, for one file or all of them.
/// Rendered by the versions panel so "what changed" is something you can
/// read rather than a count you have to take on trust.
export async function readVersionDiff(
  args: { cwd: string; sha: string; file?: string },
): Promise<{ ok: true; diff: string } | { ok: false; error: string }> {
  const res = await runGitAsync(
    [
      'show',
      '--format=',
      '--no-color',
      args.sha,
      ...(args.file ? ['--', args.file] : []),
    ],
    args.cwd,
  );
  if (res.exitCode !== 0) {
    return { ok: false, error: res.stderr.trim() || res.stdout.trim() };
  }
  return { ok: true, diff: res.stdout };
}

/// Put the folder back to how it was at `sha`, as a NEW version on top.
///
/// Never rewinds history: the current state is checkpointed first, then the
/// old tree is written over the working copy and committed. So restoring is
/// itself undoable — which is the whole point of offering it to someone who
/// cannot read a git log.
export async function restoreProjectVersion(
  args: { cwd: string; sha: string; label: string },
): Promise<{ ok: true; sha: string } | { ok: false; error: string }> {
  const verify = await runGitAsync(['rev-parse', '--verify', `${args.sha}^{commit}`], args.cwd);
  if (verify.exitCode !== 0) return { ok: false, error: 'That version no longer exists.' };

  // Safety net first. `nothingToCommit` is fine — it means the folder was
  // already clean, so there is nothing at risk.
  const guard = await commitAllAsync({ cwd: args.cwd, message: 'Before restoring' });
  if (!guard.ok && !guard.nothingToCommit) return { ok: false, error: guard.error };

  // `read-tree -u --reset` makes the working tree and index match the old
  // commit exactly — including files added since, which a `checkout -- .`
  // would leave behind. HEAD is untouched, so the next commit lands on top.
  const reset = await runGitAsync(['read-tree', '-u', '--reset', args.sha], args.cwd);
  if (reset.exitCode !== 0) {
    return { ok: false, error: reset.stderr.trim() || reset.stdout.trim() };
  }
  const done = await commitAllAsync({ cwd: args.cwd, message: `Restored ${args.label}` });
  if (!done.ok) {
    if (done.nothingToCommit) {
      return { ok: false, error: 'That version is the same as what you have now.' };
    }
    return { ok: false, error: done.error };
  }
  return { ok: true, sha: done.sha };
}

/// Put ONE document back to how it was at `sha`, leaving everything else in
/// the folder alone.
///
/// The sibling of `restoreProjectVersion`, and deliberately not a thin
/// wrapper on it: that one resets the whole tree, which is right when the
/// question is "put the folder back to Tuesday" and wrong when it is "undo
/// what this got done to it". A document view offering a button that quietly
/// reverts every other file would be the worst kind of surprise.
///
/// Same safety shape as the whole-folder restore: commit whatever is loose
/// first, so the state being replaced is itself recoverable, and commit the
/// result so the restore is a version you can come forward from.
export async function restoreProjectFileVersion(
  args: { cwd: string; sha: string; relPath: string; label: string },
): Promise<{ ok: true; sha: string } | { ok: false; error: string }> {
  const verify = await runGitAsync(['rev-parse', '--verify', `${args.sha}^{commit}`], args.cwd);
  if (verify.exitCode !== 0) return { ok: false, error: 'That version no longer exists.' };

  // Ask whether the path existed in that commit before touching anything. A
  // failed `checkout` after the guard commit would leave a "Before restoring"
  // version behind for a restore that never happened.
  const known = await runGitAsync(['cat-file', '-e', `${args.sha}:${args.relPath}`], args.cwd);
  if (known.exitCode !== 0) {
    return { ok: false, error: "That version doesn't have this document." };
  }

  const guard = await commitAllAsync({ cwd: args.cwd, message: 'Before restoring' });
  if (!guard.ok && !guard.nothingToCommit) return { ok: false, error: guard.error };

  // `--` so a path that looks like a revision can never be read as one.
  const checkout = await runGitAsync(['checkout', args.sha, '--', args.relPath], args.cwd);
  if (checkout.exitCode !== 0) {
    return { ok: false, error: checkout.stderr.trim() || checkout.stdout.trim() };
  }
  const done = await commitAllAsync({ cwd: args.cwd, message: `Restored ${args.label}` });
  if (!done.ok) {
    if (done.nothingToCommit) {
      return { ok: false, error: 'That version of this document is the same as what you have now.' };
    }
    return { ok: false, error: done.error };
  }
  return { ok: true, sha: done.sha };
}

/// Is `agentName` already used by a worktree dir or branch in this repo?
/// Lets callers pick a clean, human-meaningful name (e.g. `ABC-1234`) and
/// only fall back to a numbered suffix when there's an actual collision,
/// instead of pre-emptively appending a uuid to every name.
export function worktreeNameTaken(
  projectPath: string,
  agentName: string,
  branchPrefix: string,
): boolean {
  const slug = path.basename(projectPath);
  const worktreePath = path.join(os.homedir(), '.overcli', 'worktrees', slug, agentName);
  if (fs.existsSync(worktreePath)) return true;
  const branchName = `${branchPrefix}${agentName}`;
  return runGit(['rev-parse', '--verify', branchName], projectPath).exitCode === 0;
}

/// Create a detached-HEAD worktree pointing at `targetBranch` — used by
/// the review agent so the user can examine someone else's branch
/// without disturbing their main checkout. We don't create a new branch
/// here; the worktree lives at the same commit the target points to and
/// will show as detached in `git status`. Resolves local refs first,
/// then `origin/<branch>`. Fetches from origin before resolving so newly
/// pushed branches show up without the user having to `git fetch` first.
/// A working tree for picking a branch back up — from the Work view, when a
/// run or agent chat worked on a branch whose worktree has since been cleaned
/// up. Reuses a worktree that already has the branch checked out (so it never
/// collides with one), reports when that is the main checkout itself, and
/// otherwise adds a fresh one under ~/.overcli/worktrees — from the local
/// branch, or tracking origin's when only the remote kept it.
export function worktreeForBranch(args: {
  projectPath: string;
  branch: string;
}):
  | { ok: true; worktreePath: string; reused: boolean; mainCheckout: boolean }
  | { ok: false; error: string } {
  if (runGit(['rev-parse', '--is-inside-work-tree'], args.projectPath).exitCode !== 0) {
    return { ok: false, error: `${args.projectPath} isn't a git repo.` };
  }
  if (runGit(['check-ref-format', '--branch', args.branch], args.projectPath).exitCode !== 0) {
    return { ok: false, error: `"${args.branch}" isn't a valid branch name.` };
  }
  const listing = runGit(['worktree', 'list', '--porcelain'], args.projectPath);
  if (listing.exitCode === 0) {
    let current: string | null = null;
    for (const line of listing.stdout.split('\n')) {
      if (line.startsWith('worktree ')) current = line.slice('worktree '.length).trim();
      else if (line.trim() === `branch refs/heads/${args.branch}` && current) {
        // Git still lists a worktree whose folder was deleted by hand (it
        // reports it as prunable). Handing that path back opens nothing, and
        // it holds the branch so a fresh add would refuse — prune it and
        // fall through to adding one.
        if (!fs.existsSync(current)) {
          runGit(['worktree', 'prune'], args.projectPath);
          break;
        }
        const mainCheckout = path.resolve(current) === path.resolve(args.projectPath);
        return { ok: true, worktreePath: current, reused: true, mainCheckout };
      }
    }
  }
  const local = runGit(['rev-parse', '--verify', '--quiet', `refs/heads/${args.branch}`], args.projectPath).exitCode === 0;
  if (!local) {
    const hasOrigin = runGit(['remote', 'get-url', 'origin'], args.projectPath).exitCode === 0;
    if (hasOrigin) runGitNoPrompt(['fetch', 'origin', args.branch], args.projectPath);
    const remote =
      runGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${args.branch}`], args.projectPath).exitCode === 0;
    if (!remote) return { ok: false, error: `Branch "${args.branch}" no longer exists here or on origin.` };
  }
  const root = path.join(os.homedir(), '.overcli', 'worktrees', path.basename(args.projectPath));
  fs.mkdirSync(root, { recursive: true });
  const base = args.branch.replace(/[^A-Za-z0-9._-]+/g, '-');
  let worktreePath = path.join(root, base);
  for (let n = 2; fs.existsSync(worktreePath); n++) worktreePath = path.join(root, `${base}-${n}`);
  const res = local
    ? runGit(['worktree', 'add', worktreePath, args.branch], args.projectPath)
    : runGit(['worktree', 'add', '-b', args.branch, worktreePath, `origin/${args.branch}`], args.projectPath);
  if (res.exitCode !== 0) {
    return { ok: false, error: `git worktree add failed:\n${res.stderr || res.stdout}` };
  }
  return { ok: true, worktreePath, reused: false, mainCheckout: false };
}

/// The worktrees linked to a repo that have a branch checked out — every
/// `git worktree list` entry except the main checkout itself, detached HEADs
/// and folders deleted by hand. Backs the flow launcher's "existing" run-in
/// choice, which runs a flow inside one of these instead of forking a new one.
export function listLinkedWorktrees(projectPath: string): Array<{ branch: string; worktreePath: string }> {
  const listing = runGit(['worktree', 'list', '--porcelain'], projectPath);
  if (listing.exitCode !== 0) return [];
  const main = path.resolve(projectPath);
  const out: Array<{ branch: string; worktreePath: string }> = [];
  let current: string | null = null;
  for (const line of listing.stdout.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length).trim();
    else if (line.startsWith('branch refs/heads/') && current) {
      if (path.resolve(current) !== main && fs.existsSync(current)) {
        out.push({ branch: line.slice('branch refs/heads/'.length).trim(), worktreePath: current });
      }
      current = null;
    }
  }
  return out;
}

export function createReviewWorktree(args: {
  projectPath: string;
  agentName: string;
  targetBranch: string;
}): { ok: true; worktreePath: string; resolvedTarget: string } | { ok: false; error: string } {
  const repoCheck = runGit(['rev-parse', '--is-inside-work-tree'], args.projectPath);
  if (repoCheck.exitCode !== 0) {
    return { ok: false, error: `${args.projectPath} isn't a git repo.` };
  }
  // Best-effort fetch so a remote branch that exists on origin but
  // hasn't been mirrored locally is resolvable.
  const hasOrigin = runGit(['remote', 'get-url', 'origin'], args.projectPath).exitCode === 0;
  if (hasOrigin) runGitNoPrompt(['fetch', 'origin', '--prune'], args.projectPath);
  const resolved = resolveBaseBranchStartPoint(args.projectPath, args.targetBranch);
  if (!resolved) {
    return {
      ok: false,
      error: `Branch "${args.targetBranch}" doesn't exist locally or on origin.`,
    };
  }
  const slug = path.basename(args.projectPath);
  const root = path.join(os.homedir(), '.overcli', 'worktrees', slug);
  fs.mkdirSync(root, { recursive: true });
  const worktreePath = path.join(root, `review-${args.agentName}`);
  if (fs.existsSync(worktreePath)) {
    return {
      ok: false,
      error: `A worktree already exists at ${worktreePath}. Dismiss the existing review first.`,
    };
  }
  const res = runGit(['worktree', 'add', '--detach', worktreePath, resolved], args.projectPath);
  if (res.exitCode !== 0) {
    return { ok: false, error: res.stderr.trim() || res.stdout.trim() || `git exited with ${res.exitCode}` };
  }
  return { ok: true, worktreePath, resolvedTarget: resolved };
}

/// Turn a detached review worktree into a regular branch-owning worktree
/// by creating `<branchPrefix><agentName>` at HEAD and switching onto it.
/// No-op if the worktree is already on a branch.
export function promoteReviewWorktree(args: {
  projectPath: string;
  worktreePath: string;
  agentName: string;
  branchPrefix: string;
}): { ok: true; branchName: string } | { ok: false; error: string } {
  const currentBranch = runGit(['branch', '--show-current'], args.worktreePath);
  if (currentBranch.exitCode === 0 && currentBranch.stdout.trim()) {
    return { ok: true, branchName: currentBranch.stdout.trim() };
  }
  const branchName = `${args.branchPrefix}${args.agentName}`;
  // If the branch already exists (user promoted, dismissed, then
  // re-created with the same name) switch to it instead of re-creating.
  const existing = runGit(['rev-parse', '--verify', branchName], args.projectPath);
  const switchRes =
    existing.exitCode === 0
      ? runGit(['switch', branchName], args.worktreePath)
      : runGit(['switch', '-c', branchName], args.worktreePath);
  if (switchRes.exitCode !== 0) {
    return { ok: false, error: switchRes.stderr.trim() || switchRes.stdout.trim() };
  }
  return { ok: true, branchName };
}

/// "Check out locally" for a review worktree: switch the main project
/// repo onto the same branch the review was inspecting, auto-stashing
/// any WIP in the project tree, then remove the worktree. The review
/// worktree itself is detached so there's no auto-commit step — any
/// accidental edits in the worktree are discarded on removal.
export function switchProjectToBranch(args: {
  projectPath: string;
  worktreePath: string;
  targetBranch: string;
}): { ok: true; message: string; stashed: boolean } | { ok: false; error: string } {
  const projectStatus = runGit(['status', '--porcelain'], args.projectPath);
  if (projectStatus.exitCode !== 0) {
    return {
      ok: false,
      error: `git status failed in project repo: ${projectStatus.stderr || projectStatus.stdout}`,
    };
  }
  let stashed = false;
  if (projectStatus.stdout.trim()) {
    const stash = runGit(
      ['stash', 'push', '-u', '-m', `overcli: auto-stash before reviewing ${args.targetBranch}`],
      args.projectPath,
    );
    if (stash.exitCode !== 0) {
      return { ok: false, error: `git stash failed: ${stash.stderr || stash.stdout}` };
    }
    stashed = true;
  }
  // Remove the worktree before we move the project onto the target
  // branch — git won't allow the same branch in two worktrees.
  const remove = runGit(['worktree', 'remove', '--force', args.worktreePath], args.projectPath);
  if (remove.exitCode !== 0) {
    return { ok: false, error: `git worktree remove failed: ${remove.stderr || remove.stdout}` };
  }
  // `git switch <branch>` handles both local-tracking and remote-only
  // branches (creates a local tracking branch automatically in the
  // latter case). Strip a leading `origin/` so the local branch name
  // matches what the user expects.
  const short = args.targetBranch.startsWith('origin/')
    ? args.targetBranch.slice('origin/'.length)
    : args.targetBranch;
  const switchRes = runGit(['switch', short], args.projectPath);
  if (switchRes.exitCode !== 0) {
    return { ok: false, error: `git switch failed: ${switchRes.stderr || switchRes.stdout}` };
  }
  const parts = [`Checked out ${short} in ${args.projectPath}.`];
  if (stashed) parts.push('Your previous changes are in `git stash` — run `git stash pop` to restore.');
  return { ok: true, message: parts.join(' '), stashed };
}

/// Stash any dirty working tree, then `git switch` onto `targetBranch`.
/// Used by the base-branch-mismatch banner to put a non-worktree
/// conversation's project repo back onto the branch the conv was started
/// on. The stash stays on the stack — users `git stash pop` later.
export function switchBranch(args: {
  cwd: string;
  targetBranch: string;
}): { ok: true; message: string; stashed: boolean } | { ok: false; error: string } {
  const status = runGit(['status', '--porcelain'], args.cwd);
  if (status.exitCode !== 0) {
    return { ok: false, error: status.stderr.trim() || status.stdout.trim() };
  }
  let stashed = false;
  if (status.stdout.trim()) {
    const stash = runGit(
      ['stash', 'push', '-u', '-m', `overcli: auto-stash before switching to ${args.targetBranch}`],
      args.cwd,
    );
    if (stash.exitCode !== 0) {
      return { ok: false, error: stash.stderr.trim() || stash.stdout.trim() };
    }
    stashed = true;
  }
  const short = args.targetBranch.startsWith('origin/')
    ? args.targetBranch.slice('origin/'.length)
    : args.targetBranch;
  const switchRes = runGit(['switch', short], args.cwd);
  if (switchRes.exitCode !== 0) {
    return { ok: false, error: switchRes.stderr.trim() || switchRes.stdout.trim() };
  }
  const parts = [`Checked out ${short}.`];
  if (stashed) parts.push('Previous changes saved in `git stash` — run `git stash pop` to restore.');
  return { ok: true, message: parts.join(' '), stashed };
}

export function removeWorktree(args: {
  projectPath: string;
  worktreePath: string;
  branchName: string;
}): { ok: boolean; error?: string; warning?: string; branchKept?: boolean } {
  const res = runGit(['worktree', 'remove', '--force', args.worktreePath], args.projectPath);
  if (res.exitCode !== 0) {
    return { ok: false, error: res.stderr.trim() || res.stdout.trim() };
  }
  // Prune the branch too. Try a safe delete first (`-d`), which refuses if
  // the branch has commits not merged into HEAD or its upstream — so we
  // never silently discard work the user might still want. Only when the
  // branch is genuinely unmerged do we force-delete (`-D`) so dismissing
  // the agent still cleans up, and we warn that the commits are recoverable
  // via reflog. Review worktrees are detached (empty branchName) — skip.
  if (args.branchName) {
    const safe = runGit(['branch', '-d', args.branchName], args.projectPath);
    if (safe.exitCode !== 0) {
      const stderr = (safe.stderr || safe.stdout).trim();
      // Force-delete ONLY when the safe delete refused because the branch
      // has unmerged commits. Any other failure (branch missing, checked
      // out elsewhere, bad name) must not trigger `-D` — the worktree is
      // already gone, so surface git's message as a non-fatal warning and
      // leave the branch untouched.
      if (/not fully merged/i.test(stderr)) {
        runGit(['branch', '-D', args.branchName], args.projectPath);
        return {
          ok: true,
          warning:
            `Branch \`${args.branchName}\` had unmerged commits and was force-deleted. ` +
            `Recover them with \`git reflog\` / \`git branch <name> <sha>\` if needed.`,
        };
      }
      // The branch is still there, so say so: callers drop their pointer to
      // a branch only when it's really gone.
      return {
        ok: true,
        branchKept: true,
        warning: `Worktree removed, but couldn't delete branch \`${args.branchName}\`: ${stderr}`,
      };
    }
  }
  return { ok: true };
}

/// Release: drop a chat's tree, keep the conversation (the renderer's
/// `git:releaseWorktree`). Unattended (auto-tidy), the scan that picked the
/// tree is older than this moment: a chat may have resumed in it since. So
/// a turn in flight keeps it, and git is left to refuse a tree with changes
/// (no --force). The session re-homing is the same move
/// `git:checkoutAgentLocally` makes and for the same reason: the
/// conversation's cwd becomes the project root, and a Claude session file
/// left under the worktree's slug would be unreachable from there.
export async function releaseWorktree(
  args: {
    projectPath: string;
    worktreePath: string;
    branchName: string | null;
    keepBranch?: boolean;
    keepUnmerged?: boolean;
    sessionId?: string;
    unattended?: boolean;
    conversationId?: string;
  },
  deps: {
    turnPending: (conversationId: string) => boolean;
    /// Stops new turns starting on the conversation until the returned
    /// function is called. Taken in the same tick as the `turnPending` check
    /// and held across the remove, so a turn can't start in the gap and lose
    /// its cwd.
    holdTurns?: (conversationId: string) => () => void;
    migrateSession: (args: { worktreePath: string; projectPath: string; sessionId: string }) => void;
  },
): Promise<{ ok: boolean; error?: string; warning?: string ; branchKept?: boolean }> {
  let unhold: (() => void) | undefined;
  if (args.unattended && args.conversationId) {
    if (deps.turnPending(args.conversationId)) return { ok: false, error: 'kept: its chat is running' };
    if (releasing.has(args.worktreePath)) return { ok: false, error: 'kept: it is already being released' };
    unhold = deps.holdTurns?.(args.conversationId);
  }
  releasing.add(args.worktreePath);
  try {
    const res = await removeWorktreeAsync({
      projectPath: args.projectPath,
      worktreePath: args.worktreePath,
      branchName: args.keepBranch === false ? (args.branchName ?? '') : '',
      ...(args.keepUnmerged ? { keepUnmerged: true } : {}),
      ...(args.unattended ? { force: false } : {}),
    });
    if (!res.ok) return res;
    if (args.sessionId) {
      deps.migrateSession({ worktreePath: args.worktreePath, projectPath: args.projectPath, sessionId: args.sessionId });
    }
    return res;
  } finally {
    releasing.delete(args.worktreePath);
    unhold?.();
  }
}

/// Trees a release is removing right now, so a second release of the same
/// tree (a sweep overlapping auto-tidy) waits its turn rather than racing.
const releasing = new Set<string>();

/// git's answer to an unforced remove of a tree with submodules, clean or not.
const SUBMODULE_REFUSAL = /containing submodules cannot be moved or removed/i;

/// Async sibling of `removeWorktree`. `removeWorktree` shells out via the
/// blocking `runGit`/`spawnSync`, which freezes the main-process thread for
/// the whole `git worktree remove --force` — noticeable as a UI beachball on
/// a large repo. The flow-delete path runs teardown in the background and has
/// no need for a synchronous result, so it uses this version, which yields to
/// the event loop between git calls. Behaviour otherwise mirrors `removeWorktree`.
export async function removeWorktreeAsync(args: {
  projectPath: string;
  worktreePath: string;
  branchName: string;
  /// Default true. Without it git itself refuses a tree with modified or
  /// untracked files, at the moment of removal: what an unattended remove
  /// wants, since whatever it was told about the tree is by then old news.
  force?: boolean;
  /// Delete the branch only if git calls it merged (`branch -d`); keep one with
  /// commits git can't vouch for instead of force-deleting it. Clean up's rule.
  keepUnmerged?: boolean;
}): Promise<{ ok: boolean; error?: string; warning?: string; branchKept?: boolean }> {
  let res = await runGitAsync(
    ['worktree', 'remove', ...(args.force === false ? [] : ['--force']), args.worktreePath],
    args.projectPath,
  );
  // git refuses any tree with submodules unless forced, clean or not. Look
  // again, submodules included, and force only a tree that has nothing in it
  // to lose; one with changes is kept, as any other would be.
  if (res.exitCode !== 0 && args.force === false && SUBMODULE_REFUSAL.test(res.stderr + res.stdout)) {
    const status = await runGitAsync(['status', '--porcelain', '--ignore-submodules=none'], args.worktreePath);
    if (status.exitCode !== 0 || status.stdout.trim()) {
      return { ok: false, error: 'kept: it has changes that were not there when you were asked' };
    }
    res = await runGitAsync(['worktree', 'remove', '--force', args.worktreePath], args.projectPath);
  }
  if (res.exitCode !== 0) {
    const error = res.stderr.trim() || res.stdout.trim();
    return { ok: false, error: /modified or untracked/i.test(error) ? 'kept: it has changes that were not there when you were asked' : error };
  }
  if (args.branchName) {
    const safe = await runGitAsync(['branch', '-d', args.branchName], args.projectPath);
    if (safe.exitCode !== 0) {
      const stderr = (safe.stderr || safe.stdout).trim();
      if (/not fully merged/i.test(stderr) && args.keepUnmerged) return { ok: true, branchKept: true };
      if (/not fully merged/i.test(stderr)) {
        await runGitAsync(['branch', '-D', args.branchName], args.projectPath);
        return {
          ok: true,
          warning:
            `Branch \`${args.branchName}\` had unmerged commits and was force-deleted. ` +
            `Recover them with \`git reflog\` / \`git branch <name> <sha>\` if needed.`,
        };
      }
      // The branch is still there, so say so: callers drop their pointer to
      // a branch only when it's really gone.
      return {
        ok: true,
        branchKept: true,
        warning: `Worktree removed, but couldn't delete branch \`${args.branchName}\`: ${stderr}`,
      };
    }
  }
  return { ok: true };
}

/// Auto-commit dirty worktree state, stash any uncommitted changes in the
/// project repo, remove the worktree (keeping the branch), then
/// `git switch` the project repo onto it — so the user can keep working on
/// the agent's branch in their normal IDE / GitHub Desktop. The project-side
/// stash is left on the stack (not popped) since those changes belong to
/// the previous branch, not this one; the user can `git stash pop` later
/// when they switch back.
export function checkoutAgentLocally(args: {
  projectPath: string;
  worktreePath: string;
  branchName: string;
  commitSubject: string;
  commitBody?: string;
}): {
  ok: true;
  message: string;
  stashed: boolean;
  autoCommitted: boolean;
} | { ok: false; error: string } {
  const projectStatus = runGit(['status', '--porcelain'], args.projectPath);
  if (projectStatus.exitCode !== 0) {
    return {
      ok: false,
      error: `git status failed in project repo: ${projectStatus.stderr || projectStatus.stdout}`,
    };
  }

  const commit = autoCommitIfDirty(args.worktreePath, args.commitSubject, args.commitBody);
  if (!commit.ok) return commit;

  let stashed = false;
  if (projectStatus.stdout.trim()) {
    // `-u` so untracked files come along too — otherwise `git switch` can
    // still fail on an untracked file that would be overwritten.
    const stashMessage = `overcli: auto-stash before checking out ${args.branchName}`;
    const stash = runGit(['stash', 'push', '-u', '-m', stashMessage], args.projectPath);
    if (stash.exitCode !== 0) {
      return {
        ok: false,
        error: `git stash failed in project repo: ${stash.stderr || stash.stdout}`,
      };
    }
    stashed = true;
  }

  const remove = runGit(['worktree', 'remove', '--force', args.worktreePath], args.projectPath);
  if (remove.exitCode !== 0) {
    return {
      ok: false,
      error: `git worktree remove failed: ${remove.stderr || remove.stdout}`,
    };
  }

  const switchRes = runGit(['switch', args.branchName], args.projectPath);
  if (switchRes.exitCode !== 0) {
    return {
      ok: false,
      error: `git switch failed: ${switchRes.stderr || switchRes.stdout}`,
    };
  }

  const parts = [`Checked out ${args.branchName} in ${args.projectPath}.`];
  if (commit.committed) parts.push('Auto-committed uncommitted worktree changes first.');
  if (stashed) parts.push('Your previous branch changes are saved in `git stash` — run `git stash pop` to restore them.');
  return {
    ok: true,
    message: parts.join(' '),
    stashed,
    autoCommitted: commit.committed,
  };
}

/// Cached `gh --version` probe — checking every worktree row is wasteful
/// and `gh` isn't getting installed mid-session.
let ghAvailableCache: boolean | null = null;
function ghAvailable(): boolean {
  if (ghAvailableCache != null) return ghAvailableCache;
  const res =
    process.platform === 'win32'
      ? spawnSync('gh', ['--version'], { encoding: 'utf-8', env: gitEnv() })
      : spawnSync('/usr/bin/env', ['gh', '--version'], { encoding: 'utf-8', env: gitEnv() });
  ghAvailableCache = res.status === 0;
  return ghAvailableCache;
}

/// Pull the host out of a git remote URL. Handles both shapes git emits:
/// a real URL (`https://…`, `ssh://…`) and scp-style (`[user@]host:owner/repo`
/// — the user is optional, and `new URL` would read a userless one's host as
/// a scheme). Returns '' when neither parses (e.g. a plain filesystem path).
export function remoteHost(url: string): string {
  if (!url.includes('://')) {
    const scp = /^(?:[^/]*@)?([^/:]+):(?!\/)/.exec(url);
    if (scp) return scp[1].toLowerCase();
  }
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/// True only when the remote's *host* is github.com (or a subdomain of it).
/// A substring check would also match `https://github.com.evil.test/o/r`.
export function isGitHubRemote(url: string): boolean {
  const host = remoteHost(url);
  return host === 'github.com' || host.endsWith('.github.com');
}

/// Classify the worktree's `origin` so the UI can decide between Push and
/// Open PR. Returns 'github' only if `gh` is on PATH — so the Open PR
/// action doesn't dead-end at a missing CLI.
export async function detectRemoteKind(cwd: string): Promise<RemoteKind> {
  const res = await runGitAsync(['remote', 'get-url', 'origin'], cwd);
  if (res.exitCode !== 0) return 'none';
  const url = res.stdout.trim();
  if (!url) return 'none';
  if (isGitHubRemote(url) && ghAvailable()) return 'github';
  return 'other';
}

/// Pull the first `remote:` pack-protocol URL out of push output. GitHub,
/// GitLab and Bitbucket all emit a "create a pull/merge request" URL
/// prefixed with `remote:`. Filtering to that prefix avoids hijacking the
/// match on SSH banners / MOTD URLs (e.g. Bitbucket's post-quantum notice).
export function firstCompareURL(output: string): string | undefined {
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('remote:')) continue;
    const m = trimmed.match(/https?:\/\/\S+/);
    if (m) return m[0];
  }
  return undefined;
}

/// Stage and commit any uncommitted changes in `worktreePath`. No-op when
/// the worktree is clean. Returns an error string on failure, otherwise
/// the commit sha (or '' when there was nothing to commit).
export function autoCommitIfDirty(
  worktreePath: string,
  subject: string,
  body?: string,
  opts?: { env?: NodeJS.ProcessEnv; noHooks?: boolean },
): { ok: true; committed: boolean } | { ok: false; error: string } {
  const pre = opts?.noHooks ? ['-c', 'core.hooksPath=/dev/null'] : [];
  const g = (a: string[]) => opts?.env ? runGitWithEnv([...pre, ...a], worktreePath, opts.env) : runGit([...pre, ...a], worktreePath);
  const status = g(['status', '--porcelain']);
  if (status.exitCode !== 0) {
    return { ok: false, error: `git status failed: ${status.stderr || status.stdout}` };
  }
  if (!status.stdout.trim()) return { ok: true, committed: false };
  const add = g(['add', '-A']);
  if (add.exitCode !== 0) {
    return { ok: false, error: `git add failed: ${add.stderr || add.stdout}` };
  }
  const args = ['commit', '-m', subject];
  if (body) args.push('-m', body);
  if (opts?.noHooks) args.push('--no-verify');
  const commit = g(args);
  if (commit.exitCode !== 0) {
    return { ok: false, error: `git commit failed: ${commit.stderr || commit.stdout}` };
  }
  return { ok: true, committed: true };
}

/// Auto-commit dirty worktree state, then merge the agent branch into
/// `target` in the *project* checkout. Requires the project to be on
/// `target` and have a clean working tree — we bail loudly rather than
/// trying to stash or switch branches on the user's behalf.
///
/// Forces `--no-ff` only when `target` is the agent's `baseBranch` (i.e.
/// the canonical integration branch like `main`), preserving the merge
/// commit for PR archaeology. For intermediate feature branches we allow
/// fast-forward so the target doesn't end up with a noisy merge commit on
/// top of the work commit — which otherwise shows up as two pending
/// pushes for a single change.
export function mergeAgent(args: {
  projectPath: string;
  worktreePath: string;
  branchName: string;
  target: string;
  baseBranch: string;
  commitSubject: string;
  commitBody?: string;
}): { ok: true; message: string } | { ok: false; error: string } {
  const current = runGit(['branch', '--show-current'], args.projectPath);
  const currentBranch = current.stdout.trim();
  if (!currentBranch || currentBranch !== args.target) {
    return {
      ok: false,
      error: `Project repo is on ${currentBranch || '(detached HEAD)'}. Switch it to ${args.target} before merging.`,
    };
  }
  const status = runGit(['status', '--porcelain'], args.projectPath);
  if (status.exitCode !== 0) {
    return { ok: false, error: `git status failed in project repo: ${status.stderr || status.stdout}` };
  }
  if (status.stdout.trim()) {
    return {
      ok: false,
      error: `Project repo has uncommitted changes on ${args.target}. Commit or stash them before merging the agent branch.`,
    };
  }
  const commit = autoCommitIfDirty(args.worktreePath, args.commitSubject, args.commitBody);
  if (!commit.ok) return commit;
  const forceMergeCommit = args.target === args.baseBranch;
  const mergeArgs = forceMergeCommit
    ? ['merge', '--no-ff', '-m', `Merge agent ${args.branchName} into ${args.target}`, args.branchName]
    : ['merge', '--ff', '--no-edit', '-m', `Merge agent ${args.branchName} into ${args.target}`, args.branchName];
  const merge = runGit(mergeArgs, args.projectPath);
  if (merge.exitCode !== 0) {
    return {
      ok: false,
      error: `git merge failed:\n${merge.stderr || merge.stdout}\n\nResolve manually in ${args.projectPath} and try again.`,
    };
  }
  return { ok: true, message: `Merged ${args.branchName} into ${args.target}` };
}

/// Auto-commit any dirty worktree state, optionally fetch the latest
/// `origin/<baseBranch>`, then replay the agent branch on top of the
/// updated base. On conflicts we abort the rebase so the branch returns to
/// its pre-action state rather than leaving the worktree half-rebased.
export function rebaseAgent(args: {
  projectPath: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  commitSubject: string;
  commitBody?: string;
}): { ok: true; message: string } | { ok: false; error: string } {
  if (gitPathExists(args.worktreePath, 'rebase-merge') || gitPathExists(args.worktreePath, 'rebase-apply')) {
    return {
      ok: false,
      error: `A rebase is already in progress in ${args.worktreePath}. Finish it with \`git rebase --continue\` or abort it with \`git rebase --abort\` first.`,
    };
  }

  const baseStartPoint = resolveBaseBranchStartPoint(args.projectPath, args.baseBranch);
  if (!baseStartPoint) {
    return {
      ok: false,
      error: `Base branch "${args.baseBranch}" doesn't exist in ${args.projectPath}.`,
    };
  }

  const commit = autoCommitIfDirty(args.worktreePath, args.commitSubject, args.commitBody);
  if (!commit.ok) return commit;

  let rebaseTarget = baseStartPoint;
  let fetchWarning: string | null = null;
  const hasOrigin = runGit(['remote', 'get-url', 'origin'], args.projectPath).exitCode === 0;
  if (hasOrigin) {
    const fetch = runGitNoPrompt(['fetch', 'origin', args.baseBranch], args.projectPath);
    if (fetch.exitCode === 0) {
      const remoteRef = `refs/remotes/origin/${args.baseBranch}`;
      if (runGit(['rev-parse', '--verify', '--quiet', `${remoteRef}^{commit}`], args.projectPath).exitCode === 0) {
        rebaseTarget = remoteRef;
      }
    } else {
      fetchWarning = `Couldn't fetch origin/${args.baseBranch}; rebased onto ${baseStartPoint} instead.`;
    }
  }

  const rebase = runGitNoPrompt(['rebase', rebaseTarget], args.worktreePath);
  if (rebase.exitCode !== 0) {
    const abort = runGit(['rebase', '--abort'], args.worktreePath);
    const abortMessage =
      abort.exitCode === 0
        ? 'The rebase was aborted and your branch was restored to its previous state.'
        : `The rebase could not be aborted automatically. Check ${args.worktreePath} and run \`git rebase --abort\` manually.`;
    return {
      ok: false,
      error: `git rebase failed:\n${rebase.stderr || rebase.stdout}\n\n${abortMessage}`,
    };
  }

  const parts = [`Rebased ${args.branchName} onto ${rebaseTarget}.`];
  if (commit.committed) parts.push('Auto-committed uncommitted worktree changes first.');
  if (fetchWarning) parts.push(fetchWarning);
  else if (rebaseTarget.startsWith('refs/remotes/origin/')) {
    parts.push(`Fetched the latest origin/${args.baseBranch} before replaying commits.`);
  }
  return { ok: true, message: parts.join(' ') };
}

/// Auto-commit any dirty worktree state, then `git push -u origin <branch>`.
/// Sets `GIT_TERMINAL_PROMPT=0` so a missing credential helper fails fast
/// with a visible error instead of hanging on an invisible stdin prompt.
export function pushBranch(args: {
  worktreePath: string;
  branchName: string;
  commitSubject: string;
  commitBody?: string;
  env?: NodeJS.ProcessEnv;
  noHooks?: boolean;
}): { ok: true; message: string; compareUrl?: string } | { ok: false; error: string } {
  const commit = autoCommitIfDirty(args.worktreePath, args.commitSubject, args.commitBody, { env: args.env, noHooks: args.noHooks });
  if (!commit.ok) return commit;
  const pushArgs = [...(args.noHooks ? ['-c', 'core.hooksPath=/dev/null'] : []), 'push', ...(args.noHooks ? ['--no-verify'] : []), '-u', 'origin', args.branchName];
  const res = args.env ? runGitWithEnv(pushArgs, args.worktreePath, args.env) : runGitNoPrompt(pushArgs, args.worktreePath);
  const stdout = res.stdout;
  const stderr = res.stderr;
  if (res.exitCode !== 0) {
    return {
      ok: false,
      error: `git push failed:\n${stderr || stdout}`,
    };
  }
  const combined = stderr + '\n' + stdout;
  const compareUrl = firstCompareURL(combined);
  const message = compareUrl
    ? `Pushed ${args.branchName}. Open a request at: ${compareUrl}`
    : `Pushed ${args.branchName} to origin.`;
  return { ok: true, message, compareUrl };
}

/// Push + `gh pr create`. `gh` is invoked from /usr/bin/env so we pick it
/// up on the user's augmented PATH (homebrew, ~/.local/bin) even when the
/// app was launched from Finder with a minimal environment.
export function openPR(args: {
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  title: string;
  body: string;
  commitSubject: string;
  commitBody?: string;
}): { ok: true; message: string; url?: string } | { ok: false; error: string } {
  const push = pushBranch({
    worktreePath: args.worktreePath,
    branchName: args.branchName,
    commitSubject: args.commitSubject,
    commitBody: args.commitBody,
  });
  if (!push.ok) return push;
  const ghArgs = [
    'pr',
    'create',
    '--title',
    args.title,
    '--body',
    args.body,
    '--head',
    args.branchName,
    '--base',
    args.baseBranch,
  ];
  const res =
    process.platform === 'win32'
      ? spawnSync('gh', ghArgs, { cwd: args.worktreePath, encoding: 'utf-8', env: gitEnv() })
      : spawnSync('/usr/bin/env', ['gh', ...ghArgs], {
          cwd: args.worktreePath,
          encoding: 'utf-8',
          env: gitEnv(),
        });
  const stdout = (res.stdout ?? '').trim();
  const stderr = res.stderr ?? '';
  if (res.status !== 0) {
    return { ok: false, error: `gh pr create failed:\n${stderr || stdout}` };
  }
  return {
    ok: true,
    message: stdout ? `PR created: ${stdout}` : 'Pull request created',
    url: stdout || undefined,
  };
}

/// Compute everything the diff/merge sheet needs in one shell-out pass:
/// file counts, commits ahead, dirty state, project branch, remote kind,
/// merged status, and whether the *main* project checkout has dirty files
/// that belong in the worktree. Runs in two parallel rounds (base-independent
/// reads alongside the base resolution, then the base-relative ones) — the
/// review sheets call this once per project and the serial version made a
/// many-project run feel like it had hung.
export async function worktreeStatus(args: {
  projectPath: string;
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  baselineCommit?: string | null;
}): Promise<WorktreeStatus> {
  // Every number below is measured from the live divergence point, not the
  // frozen fork point — otherwise the counts here contradict the file list
  // in the same sheet (which comes from `worktreeDiff`). One consequence
  // worth knowing: `isMergedIntoBase` now goes true for a worktree whose
  // work has actually landed upstream, which disables the merge button.
  // That's the honest answer — there is nothing left to merge.
  const { preferredBranch, fallbackCommit } = splitBaseArg(args.baseBranch, args.baselineCommit);

  // Round 1: the base resolution plus every query that doesn't depend on
  // the base it produces. These used to run one after another — six git
  // spawns of 40-250ms each, per member — and the workspace review sheet
  // fans this out over every project in a run, so the wait was mostly
  // round-trips queueing behind each other rather than git being slow.
  const [resolvedBase, untracked, status, projectBranch, remoteKind, mainStatus] =
    await Promise.all([
      resolveDiffBase({
        cwd: args.worktreePath,
        preferredBranch,
        fallbackCommit,
      }),
      // numstat below omits untracked files, so a net-new file the agent
      // wrote but never staged wouldn't be counted — leaving the badge
      // ("1 file +3") out of sync with the diff sheet, which does include
      // those files. Tally the same `--exclude-standard` set the diff uses.
      runGitAsync(['ls-files', '--others', '--exclude-standard'], args.worktreePath),
      runGitAsync(['status', '--porcelain'], args.worktreePath),
      runGitAsync(['branch', '--show-current'], args.projectPath),
      detectRemoteKind(args.worktreePath),
      // "agent wrote to the wrong tree" detector: count dirty files in the
      // main project checkout. This is noisy (the user may have their own
      // WIP) but is the only signal we have without spelunking into the
      // runner's event stream.
      runGitAsync(['status', '--porcelain'], args.projectPath),
    ]);
  const base = resolvedBase.commit;

  // Round 2: the three base-relative reads, which can only start once the
  // base is known, but need nothing from each other.
  //
  // Every number below is measured from the live divergence point, not the
  // frozen fork point — otherwise the counts here contradict the file list
  // in the same sheet (which comes from `worktreeDiff`). One consequence
  // worth knowing: `isMergedIntoBase` now goes true for a worktree whose
  // work has actually landed upstream, which disables the merge button.
  // That's the honest answer — there is nothing left to merge.
  //
  // `git diff --numstat <base>` (working-tree-vs-base) rolls committed +
  // uncommitted divergence into a single pass, so every file the agent
  // has touched shows up exactly once — no double-counting.
  const [numstat, ahead, isAncestor] = await Promise.all([
    runGitAsync(['diff', '--numstat', base, '--'], args.worktreePath),
    runGitAsync(['rev-list', '--count', `${base}..HEAD`], args.worktreePath),
    runGitAsync(['merge-base', '--is-ancestor', 'HEAD', base], args.worktreePath),
  ]);

  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  if (numstat.exitCode === 0) {
    for (const line of numstat.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      const add = parseInt(parts[0], 10);
      const del = parseInt(parts[1], 10);
      filesChanged += 1;
      if (!Number.isNaN(add)) insertions += add;
      if (!Number.isNaN(del)) deletions += del;
    }
  }

  // Untracked files are pure additions, so their line count comes off disk.
  // One read per file, all in flight together.
  if (untracked.exitCode === 0) {
    const paths = untracked.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const lineCounts = await Promise.all(
      paths.map((p) => countLinesOnDiskAsync(path.join(args.worktreePath, p))),
    );
    filesChanged += paths.length;
    for (const n of lineCounts) insertions += n;
  }

  const commitsAhead = ahead.exitCode === 0 ? parseInt(ahead.stdout.trim(), 10) || 0 : 0;
  const hasUncommittedChanges = status.exitCode === 0 && !!status.stdout.trim();

  // exit 0 = HEAD is already in base, 1 = diverged. Treat errors (2) as
  // "not merged" so we don't wrongly disable the merge button.
  //
  // "Merged" must mean there's nothing left to bring back: HEAD is in base,
  // no commits ahead, AND no pending work. Without the last two clauses a
  // worktree whose changes were never committed reads as merged — HEAD still
  // equals base, so it's trivially an ancestor — which both mislabels it and
  // disables the merge button even though there are uncommitted changes to
  // land.
  // Commits ahead with nothing pending may still have landed: a squash merge
  // leaves no history for the checks above to see.
  const landed =
    commitsAhead > 0 && !hasUncommittedChanges
      ? await landedOnBase(args.worktreePath, 'HEAD', args.baseBranch)
      : null;
  const isMergedIntoBase =
    !!landed ||
    (isAncestor.exitCode === 0 &&
      commitsAhead === 0 &&
      !hasUncommittedChanges &&
      filesChanged === 0);

  const currentProjectBranch =
    projectBranch.exitCode === 0 && projectBranch.stdout.trim()
      ? projectBranch.stdout.trim()
      : null;

  const mainTreeDirtyFiles =
    mainStatus.exitCode === 0
      ? mainStatus.stdout.split('\n').filter((l) => l.trim()).length
      : 0;

  return {
    filesChanged,
    insertions,
    deletions,
    commitsAhead,
    hasUncommittedChanges,
    isMergedIntoBase,
    ...(landed === 'squash' ? { squashMerged: true } : {}),
    currentProjectBranch,
    remoteKind,
    mainTreeDirtyFiles,
  };
}

/// Unified diff of a worktree against `baseBranch`, including newly created
/// files. A plain `git diff <base>` only reports *tracked* changes, so a file
/// the agent wrote but never `git add`-ed (untracked) is silently dropped from
/// the review sheet. We mirror what `git merge` would actually bring across:
/// the tracked diff, plus a synthetic `new file` block per untracked path via
/// `git diff --no-index /dev/null <path>`. `--exclude-standard` honours
/// .gitignore so build output and node_modules stay out. Returns the same
/// `{ stdout, stderr, exitCode }` shape as `git:run` so the renderer can treat
/// it identically.
export async function worktreeDiff(args: {
  cwd: string;
  baseBranch: string;
  baselineCommit?: string | null;
}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { preferredBranch, fallbackCommit } = splitBaseArg(args.baseBranch, args.baselineCommit);
  const { commit: base } = await resolveDiffBase({
    cwd: args.cwd,
    preferredBranch,
    fallbackCommit,
  });
  const tracked = await runGitAsync(['diff', '--no-color', '--no-ext-diff', base, '--'], args.cwd);
  // A failed tracked diff (bad ref, not a repo) is fatal — surface it as-is
  // rather than returning a partial untracked-only diff that hides the error.
  if (tracked.exitCode !== 0) return tracked;

  const untrackedList = await runGitAsync(['ls-files', '--others', '--exclude-standard'], args.cwd);
  const untrackedPaths =
    untrackedList.exitCode === 0
      ? untrackedList.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
      : [];

  const blocks = [tracked.stdout];
  for (const p of untrackedPaths) {
    // `--no-index` exits 1 when the two inputs differ — the normal case when
    // diffing a real file against /dev/null — so 1 isn't a failure here.
    // Anything else (missing file, etc.) we skip rather than abort.
    const r = await runGitAsync(['diff', '--no-color', '--no-ext-diff', '--no-index', '/dev/null', p], args.cwd);
    if ((r.exitCode === 0 || r.exitCode === 1) && r.stdout) blocks.push(r.stdout);
  }

  return { stdout: blocks.filter(Boolean).join(''), stderr: tracked.stderr, exitCode: 0 };
}

/// Discard all uncommitted changes to a single tracked file, resetting both
/// the index and working tree to the file's HEAD version. Backs the
/// explorer diff view's "Revert" action.
///
/// This is destructive, so the renderer confirms with the user first and
/// the IPC handler re-validates `cwd` against the registered roots before
/// calling in. `checkout HEAD -- <path>` (rather than plain `restore`)
/// clears staged and unstaged edits in one shot; the `--` guards a path
/// that might otherwise parse as a ref or option. Untracked (brand-new)
/// files aren't in HEAD, so git reports an error we surface verbatim.
export function restoreFileToHead(args: {
  cwd: string;
  path: string;
}): { ok: true } | { ok: false; error: string } {
  const { cwd, path } = args;
  if (!path || path === '.') {
    return { ok: false, error: 'Refusing to revert without a specific file path.' };
  }
  const res = runGit(['checkout', 'HEAD', '--', path], cwd);
  if (res.exitCode !== 0) {
    return { ok: false, error: res.stderr.trim() || `git checkout exited ${res.exitCode}` };
  }
  return { ok: true };
}

/// Cheapest possible "what branch is this repo on right now". One git
/// invocation, no diff math, no file walks. Used by the
/// base-branch-mismatch banner which only needs the branch name and is
/// called on every conversation focus.
export function currentBranch(cwd: string): BranchProbe {
  if (!cwd) return { isRepo: false, branch: '' };
  return readCurrentBranch(runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd));
}

/// Result of the cheap branch probe. `probeFailed` separates "we asked git
/// and it said this isn't a repo" from "we never got an answer" — a spawn
/// failure, a timeout, git missing. Both used to arrive as `isRepo: false`,
/// and callers that treat that as "not a code project" then latch onto a
/// transient failure (the startup burst spawns one git per project) and
/// mis-frame a real repo until the window is restarted.
export type BranchProbe = { isRepo: boolean; branch: string; probeFailed?: boolean };

/// Async sibling of `currentBranch`, for the renderer. `runGit` is
/// `spawnSync`, which stalls the single main-process thread for the whole
/// invocation — including the `runner:send` IPC queued behind it. Cheap as
/// this probe is, it sits on the path between the user hitting enter and the
/// conversation appearing, so it does not get to block anything.
export async function currentBranchAsync(cwd: string): Promise<BranchProbe> {
  if (!cwd) return { isRepo: false, branch: '' };
  return readCurrentBranch(await runGitAsync(['rev-parse', '--abbrev-ref', 'HEAD'], cwd));
}

function readCurrentBranch(res: GitResult): BranchProbe {
  if (res.exitCode !== 0) {
    // 128 is git's own "not a git repository" — a real answer. Anything
    // else (notably -1, `runGitAsync`'s spawn-failure code) means the probe
    // never ran, and saying "not a repo" would be a guess.
    return { isRepo: false, branch: '', ...(res.exitCode === 128 ? {} : { probeFailed: true }) };
  }
  const branch = res.stdout.trim();
  // Detached HEAD: in a repo, but on no branch.
  if (!branch || branch === 'HEAD') return { isRepo: !!branch, branch: '' };
  return { isRepo: true, branch };
}

/// Per-file change entry shared by the status probes below and the
/// renderer's ChangesBar. `commitState` distinguishes changes already
/// committed on the branch (relative to the fork point) from still-
/// uncommitted working-tree edits — `'both'` means a file was committed
/// *and* has further pending edits on top. `commitStatus` is HEAD-relative
/// so everything it sees is `'uncommitted'` by definition; `worktreeChanges`
/// computes the real split.
export type CommitState = 'committed' | 'uncommitted' | 'both';
export type FileChange = {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  commitState: CommitState;
};

/// Quick probe for the header commit button. Returns `isRepo: false` when
/// `cwd` isn't a git working tree (missing `.git`, git binary missing, or
/// the path doesn't exist) so the renderer can hide the button entirely.
/// Porcelain v1 status codes are preserved in `.status` (e.g. ` M`, `??`,
/// `A `) so the UI can show staged vs unstaged vs untracked.
export async function commitStatus(cwd: string): Promise<{
  isRepo: boolean;
  currentBranch: string;
  changes: FileChange[];
  insertions: number;
  deletions: number;
}> {
  if (!cwd) {
    return { isRepo: false, currentBranch: '', changes: [], insertions: 0, deletions: 0 };
  }
  const check = await runGitAsync(['rev-parse', '--is-inside-work-tree'], cwd);
  if (check.exitCode !== 0 || check.stdout.trim() !== 'true') {
    return { isRepo: false, currentBranch: '', changes: [], insertions: 0, deletions: 0 };
  }
  const branch = await runGitAsync(['branch', '--show-current'], cwd);
  // `--untracked-files=all` so a newly-created directory is listed as one
  // entry per file inside it, not a single `?? path/to/dir/` line that
  // collapses everything the agent wrote into a zero-line directory row.
  const status = await runGitAsync(['status', '--porcelain=v1', '--untracked-files=all'], cwd);
  const statusByPath = new Map<string, string>();
  if (status.exitCode === 0) {
    for (const line of status.stdout.split('\n')) {
      if (line.length < 3) continue;
      const code = line.slice(0, 2);
      const p = line.slice(3).trim();
      if (p) statusByPath.set(p, code);
    }
  }

  // `git diff HEAD --numstat` covers staged + unstaged churn on tracked
  // files. Untracked files don't appear here, so we tally their line
  // counts from disk below — keeping the badge honest vs. the working
  // tree the user is about to commit.
  const additionsByPath = new Map<string, number>();
  const deletionsByPath = new Map<string, number>();
  let insertions = 0;
  let deletions = 0;
  const numstat = await runGitAsync(['diff', 'HEAD', '--numstat'], cwd);
  if (numstat.exitCode === 0) {
    for (const line of numstat.stdout.split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      // Binary files show '-' — skip so we don't NaN the total.
      const add = parseInt(parts[0], 10);
      const del = parseInt(parts[1], 10);
      // numstat's 3rd column is the path; for renames it may be
      // "old -> new" which porcelain surfaces as the new path. Take the
      // last whitespace-separated token as the final path.
      const p = parts.slice(2).join(' ');
      if (!p) continue;
      if (!Number.isNaN(add)) {
        insertions += add;
        additionsByPath.set(p, (additionsByPath.get(p) ?? 0) + add);
      }
      if (!Number.isNaN(del)) {
        deletions += del;
        deletionsByPath.set(p, (deletionsByPath.get(p) ?? 0) + del);
      }
    }
  }

  for (const [p, code] of statusByPath) {
    if (code !== '??') continue;
    const lines = await countLinesOnDiskAsync(path.join(cwd, p));
    if (lines > 0) {
      insertions += lines;
      additionsByPath.set(p, (additionsByPath.get(p) ?? 0) + lines);
    }
  }

  const changes: FileChange[] = Array.from(statusByPath.entries())
    .map(([p, code]) => ({
      path: p,
      status: code,
      additions: additionsByPath.get(p) ?? 0,
      deletions: deletionsByPath.get(p) ?? 0,
      // HEAD-relative probe: every file here is a working-tree change that
      // hasn't been committed yet. Once committed, `git diff HEAD` drops it.
      commitState: 'uncommitted' as const,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    isRepo: true,
    currentBranch: branch.stdout.trim(),
    changes,
    insertions,
    deletions,
  };
}

/// Base-relative per-file changes for a flow worktree, returned in the same
/// `{ path, status, additions, deletions }` shape the ChangesBar renders.
/// `commitStatus` only sees `HEAD` (`git diff HEAD`), so the moment a flow
/// step commits, its files drop out of the chat bar while still showing in
/// the review sheet — which diffs against the run's fork point. This mirrors
/// `worktreeStatus`'s scope (`git diff --numstat <base>` = committed +
/// uncommitted vs base, plus untracked files) so the bar and the review diff
/// agree on the file set.
export async function worktreeChanges(args: {
  worktreePath: string;
  baseBranch: string;
  /// The run's frozen fork point, when the caller has one. Used only as a
  /// floor/last resort — see `resolveDiffBase`.
  baselineCommit?: string | null;
}): Promise<{
  isRepo: boolean;
  currentBranch: string;
  changes: FileChange[];
  insertions: number;
  deletions: number;
  /// The ref the diff was actually measured against (`origin/master`), or
  /// null when we fell back to the frozen fork point. The UI labels the bar
  /// with it — once the count can legitimately be zero, an empty bar has to
  /// be distinguishable from a probe that failed.
  baseRef: string | null;
}> {
  const empty = {
    isRepo: false,
    currentBranch: '',
    changes: [] as FileChange[],
    insertions: 0,
    deletions: 0,
    baseRef: null,
  };
  if (!args.worktreePath || (!args.baseBranch && !args.baselineCommit)) return empty;
  const { preferredBranch, fallbackCommit } = splitBaseArg(args.baseBranch, args.baselineCommit);

  // Round 1: the repo check, the base resolution, and the two reads that
  // don't depend on the base. `workspaceCommitStatus` calls this once per
  // project, so a serial chain here multiplies across the whole workspace.
  // A non-repo path wastes the extra spawns, but they all fail immediately.
  const [check, branch, resolved, untracked, porcelain] = await Promise.all([
    runGitAsync(['rev-parse', '--is-inside-work-tree'], args.worktreePath),
    runGitAsync(['branch', '--show-current'], args.worktreePath),
    resolveDiffBase({
      cwd: args.worktreePath,
      preferredBranch,
      fallbackCommit,
    }),
    runGitAsync(['ls-files', '--others', '--exclude-standard'], args.worktreePath),
    runGitAsync(['status', '--porcelain=v1', '--untracked-files=all'], args.worktreePath),
  ]);
  if (check.exitCode !== 0 || check.stdout.trim() !== 'true') return empty;
  const base = resolved.commit;

  // Round 2: the three base-relative diffs, which need `base` but not each
  // other.
  const [numstat, nameStatus, nameStatusHead] = await Promise.all([
    runGitAsync(['diff', '--numstat', base, '--'], args.worktreePath),
    runGitAsync(['diff', '--name-status', base, '--'], args.worktreePath),
    runGitAsync(['diff', '--name-status', base, 'HEAD', '--'], args.worktreePath),
  ]);

  // `git diff --numstat <base>` rolls committed + uncommitted divergence into
  // one pass — the exact tracked-file set the review badge counts. Tab
  // separated: `add\tdel\tpath` (a rename keeps a single `old => new` field).
  const additionsByPath = new Map<string, number>();
  const deletionsByPath = new Map<string, number>();
  let insertions = 0;
  let deletions = 0;
  if (numstat.exitCode === 0) {
    for (const line of numstat.stdout.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const add = parseInt(parts[0], 10);
      const del = parseInt(parts[1], 10);
      const p = parts.slice(2).join('\t').trim();
      if (!p) continue;
      if (!Number.isNaN(add)) {
        insertions += add;
        additionsByPath.set(p, add);
      }
      if (!Number.isNaN(del)) {
        deletions += del;
        deletionsByPath.set(p, del);
      }
    }
  }

  // Per-file status letter (A/M/D/R/…) for the left-column indicator. Keyed
  // by the final path so a modified file lines up with its numstat row.
  const statusByPath = new Map<string, string>();
  if (nameStatus.exitCode === 0) {
    for (const line of nameStatus.stdout.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const code = parts[0]?.charAt(0) ?? '';
      const p = parts[parts.length - 1]?.trim();
      if (p && code) statusByPath.set(p, code);
    }
  }

  // Split the merged set into committed-vs-fork-point and still-dirty so
  // each file gets a `commitState`. `git diff --name-status <base> HEAD` is
  // what's already committed on the branch; `git status --porcelain` is
  // what's uncommitted in the working tree (staged + unstaged + untracked).
  // A file can be in both — committed once, then edited again.
  const committedPaths = new Set<string>();
  if (nameStatusHead.exitCode === 0) {
    for (const line of nameStatusHead.stdout.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const p = parts[parts.length - 1]?.trim();
      if (p) committedPaths.add(p);
    }
  }
  const uncommittedPaths = new Set<string>();
  if (porcelain.exitCode === 0) {
    for (const line of porcelain.stdout.split('\n')) {
      if (line.length < 3) continue;
      // Renames read `R  old -> new`; the new path is what the diff keys on.
      const rest = line.slice(3).trim();
      const arrow = rest.indexOf(' -> ');
      const p = arrow >= 0 ? rest.slice(arrow + 4).trim() : rest;
      if (p) uncommittedPaths.add(p);
    }
  }
  const commitStateFor = (p: string): CommitState => {
    const committed = committedPaths.has(p);
    const uncommitted = uncommittedPaths.has(p);
    if (committed && uncommitted) return 'both';
    if (committed) return 'committed';
    return 'uncommitted';
  };

  const changes: FileChange[] = [];
  const seen = new Set<string>();
  for (const p of additionsByPath.keys()) {
    seen.add(p);
    changes.push({
      path: p,
      status: statusByPath.get(p) ?? 'M',
      additions: additionsByPath.get(p) ?? 0,
      deletions: deletionsByPath.get(p) ?? 0,
      commitState: commitStateFor(p),
    });
  }
  // Safety net for a name-status entry the numstat pass didn't surface
  // (e.g. a binary file, which numstat reports as `-\t-`).
  for (const [p, code] of statusByPath) {
    if (!seen.has(p)) {
      seen.add(p);
      changes.push({ path: p, status: code, additions: 0, deletions: 0, commitState: commitStateFor(p) });
    }
  }

  // Untracked files: numstat omits them, but the review diff includes them
  // as pure additions — count them off disk so the bar matches the diff.
  if (untracked.exitCode === 0) {
    const paths: string[] = [];
    for (const line of untracked.stdout.split('\n')) {
      const p = line.trim();
      if (!p || seen.has(p)) continue;
      seen.add(p);
      paths.push(p);
    }
    // One read per file, all in flight together rather than one at a time.
    const lineCounts = await Promise.all(
      paths.map((p) => countLinesOnDiskAsync(path.join(args.worktreePath, p))),
    );
    paths.forEach((p, i) => {
      const lines = lineCounts[i];
      insertions += lines;
      changes.push({ path: p, status: '??', additions: lines, deletions: 0, commitState: 'uncommitted' });
    });
  }

  changes.sort((a, b) => a.path.localeCompare(b.path));
  return {
    isRepo: true,
    currentBranch: branch.exitCode === 0 ? branch.stdout.trim() : '',
    changes,
    insertions,
    deletions,
    baseRef: resolved.ref,
  };
}

/// Aggregate `commitStatus` across a workspace's member projects. Each
/// returned path is prefixed with the project's symlink name so it
/// resolves through the workspace root via the on-disk symlinks, and so
/// the ChangesBar shows which project a file belongs to.
export async function workspaceCommitStatus(
  members: Array<{
    name: string;
    path: string;
    baseBranch?: string;
    baselineCommit?: string | null;
  }>,
): Promise<{
  isRepo: boolean;
  currentBranch: string;
  changes: FileChange[];
  insertions: number;
  deletions: number;
  /// Only set when every member resolved to the SAME ref. Members can sit
  /// on different default branches, and labelling the aggregate with one
  /// repo's base would be a lie — so we say nothing rather than guess.
  baseRef: string | null;
}> {
  let insertions = 0;
  let deletions = 0;
  const changes: FileChange[] = [];
  let anyRepo = false;
  const baseRefs = new Set<string | null>();
  // Members of a worktree workspace run all sit on the run's branch, so the
  // aggregate has one honest branch to report. In-place runs can have members
  // on different branches — same rule as `baseRef`: say nothing rather than
  // pick one repo's branch and call it the workspace's.
  const branches = new Set<string>();
  // Names come pre-assigned by the caller (workspace members use the
  // shared basename-dedup rule; coordinator members use the project
  // name), so `name` is used verbatim as the path prefix.
  //
  // Every member is probed at once. Serially this was the whole delay
  // before the ChangesBar appeared on a workspace run: each member costs
  // several git spawns, so a run spanning a dozen-plus projects spent
  // tens of seconds walking them one at a time. The results are merged in
  // the caller's member order, so the output is unchanged.
  const probed = await Promise.all(
    members.map(async ({ name, path: projPath, baseBranch, baselineCommit }) => {
      if (!name || !projPath) return null;
      // A worktree workspace run captures a per-member fork point; count
      // against it (committed + uncommitted) so the bar matches the review
      // sheet. In-place workspace runs have no baseline — fall back to the
      // HEAD-relative probe.
      const res =
        baseBranch || baselineCommit
          ? await worktreeChanges({
              worktreePath: projPath,
              baseBranch: baseBranch ?? '',
              baselineCommit,
            })
          : // In-place workspace run: no fork point to measure from, so this
            // stays HEAD-relative and contributes no base ref.
            { ...(await commitStatus(projPath)), baseRef: null as string | null };
      return { name, res };
    }),
  );
  for (const entry of probed) {
    if (!entry) continue;
    const { name, res } = entry;
    if (!res.isRepo) continue;
    anyRepo = true;
    baseRefs.add(res.baseRef);
    branches.add(res.currentBranch);
    insertions += res.insertions;
    deletions += res.deletions;
    for (const c of res.changes) {
      changes.push({ ...c, path: `${name}/${c.path}` });
    }
  }
  changes.sort((a, b) => a.path.localeCompare(b.path));
  const [onlyRef] = baseRefs;
  const [onlyBranch] = branches;
  return {
    isRepo: anyRepo,
    currentBranch: branches.size === 1 ? onlyBranch ?? '' : '',
    changes,
    insertions,
    deletions,
    baseRef: baseRefs.size === 1 ? onlyRef ?? null : null,
  };
}

/// Count non-empty lines in a file. Used for untracked-file additions,
/// which `git diff --numstat` doesn't surface. Strips `\r` first so
/// CRLF-terminated files on Windows don't count each line as empty.
function countLinesOnDisk(filePath: string): number {
  try {
    const stat = fs.statSync(filePath);
    // Skip directories (status shows untracked dirs with a trailing /)
    // and binary blobs >1 MB so we don't freeze reading huge lockfiles.
    if (stat.isDirectory()) return 0;
    if (stat.size > 1024 * 1024) return 0;
    const buf = fs.readFileSync(filePath);
    // Cheap binary sniff: any NUL in the first 8 KB → skip.
    const sniffEnd = Math.min(buf.length, 8192);
    for (let i = 0; i < sniffEnd; i++) if (buf[i] === 0) return 0;
    const text = buf.toString('utf8');
    let n = 0;
    for (const raw of text.split('\n')) {
      if (raw.replace(/\r$/, '').length > 0) n++;
    }
    return n;
  } catch {
    return 0;
  }
}

/// Async sibling of `countLinesOnDisk` - same logic, non-blocking fs so it
/// never stalls the main-process event loop during a status probe.
async function countLinesOnDiskAsync(filePath: string): Promise<number> {
  try {
    const stat = await fs.promises.stat(filePath);
    if (stat.isDirectory()) return 0;
    if (stat.size > 1024 * 1024) return 0;
    const buf = await fs.promises.readFile(filePath);
    const sniffEnd = Math.min(buf.length, 8192);
    for (let i = 0; i < sniffEnd; i++) if (buf[i] === 0) return 0;
    const text = buf.toString('utf8');
    let n = 0;
    for (const raw of text.split('\n')) {
      if (raw.replace(/\r$/, '').length > 0) n++;
    }
    return n;
  } catch {
    return 0;
  }
}

/// `git add -A && git commit -m <msg>` on the conversation's cwd. Kept
/// intentionally simple — no push, no hook bypass. The header popover uses
/// this for the "commit" button; anything fancier (partial staging,
/// signing, amending) is out of scope for a one-click action.
export function commitAll(
  args: { cwd: string; message: string },
): { ok: true; sha: string; subject: string } | { ok: false; error: string } {
  const message = args.message.trim();
  if (!message) return { ok: false, error: 'Commit message is empty.' };
  const repoCheck = runGit(['rev-parse', '--is-inside-work-tree'], args.cwd);
  if (repoCheck.exitCode !== 0 || repoCheck.stdout.trim() !== 'true') {
    return { ok: false, error: `${args.cwd} isn't a git working tree.` };
  }
  const add = runGit(['add', '-A'], args.cwd);
  if (add.exitCode !== 0) {
    return { ok: false, error: `git add failed: ${add.stderr || add.stdout}` };
  }
  const status = runGit(['status', '--porcelain'], args.cwd);
  if (status.exitCode !== 0) {
    return { ok: false, error: `git status failed: ${status.stderr || status.stdout}` };
  }
  if (!status.stdout.trim()) {
    return { ok: false, error: 'Nothing to commit — working tree clean.' };
  }
  const commit = runGit(['commit', '-m', message], args.cwd);
  if (commit.exitCode !== 0) {
    return { ok: false, error: `git commit failed: ${commit.stderr || commit.stdout}` };
  }
  const sha = runGit(['rev-parse', 'HEAD'], args.cwd);
  return {
    ok: true,
    sha: sha.stdout.trim(),
    subject: message.split('\n')[0],
  };
}

/// Multi-repo commit for workspace conversations that span several member
/// worktrees (the symlink-farm root isn't itself a git repo, so a single
/// `git add -A` won't reach the actual checkouts). Iterates each member and
/// commits the same message in any with pending changes; reports per-member
/// successes and skips so the UI can surface them.
export function workspaceCommitAll(args: {
  projects: Array<{ name: string; path: string }>;
  message: string;
}):
  | {
      ok: true;
      committed: Array<{ name: string; sha: string }>;
      skipped: Array<{ name: string; reason: string }>;
      subject: string;
    }
  | { ok: false; error: string } {
  const message = args.message.trim();
  if (!message) return { ok: false, error: 'Commit message is empty.' };
  const committed: Array<{ name: string; sha: string }> = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  for (const { name, path: cwd } of args.projects) {
    if (!name || !cwd) continue;
    const res = commitAll({ cwd, message });
    if (res.ok) {
      committed.push({ name, sha: res.sha });
    } else {
      skipped.push({ name, reason: res.error });
    }
  }
  if (committed.length === 0) {
    const detail = skipped.length
      ? skipped.map((s) => `${s.name}: ${s.reason}`).join('\n')
      : 'No member projects had changes to commit.';
    return { ok: false, error: detail };
  }
  return { ok: true, committed, skipped, subject: message.split('\n')[0] };
}

/// Stash any dirty files in the *main* project checkout and pop them into
/// the agent's worktree. Used when the agent wrote to the wrong tree —
/// common when a CLI ignored its spawn-time cwd.
export function rescueMainTree(args: {
  projectPath: string;
  worktreePath: string;
  branchName: string;
}): { ok: true; message: string } | { ok: false; error: string } {
  const status = runGit(['status', '--porcelain'], args.projectPath);
  if (status.exitCode !== 0) {
    return { ok: false, error: `git status failed: ${status.stderr || status.stdout}` };
  }
  if (!status.stdout.trim()) {
    return { ok: true, message: 'Main project tree is already clean — nothing to rescue.' };
  }
  const stashMsg = `overcli-rescue-${args.branchName}-${Date.now()}`;
  const stash = runGit(
    ['stash', 'push', '--include-untracked', '-m', stashMsg],
    args.projectPath,
  );
  if (stash.exitCode !== 0) {
    return { ok: false, error: `git stash failed: ${stash.stderr || stash.stdout}` };
  }
  const pop = runGit(['stash', 'pop'], args.worktreePath);
  if (pop.exitCode !== 0) {
    // Best-effort: try to put the stash back in the project so we don't
    // leave the changes stranded in the stash list.
    return {
      ok: false,
      error:
        `git stash pop into worktree failed: ${pop.stderr || pop.stdout}\n\n` +
        `Your changes are preserved as stash "${stashMsg}" in ${args.projectPath}. Run \`git stash pop\` to restore.`,
    };
  }
  return { ok: true, message: `Moved dirty files into worktree ${args.worktreePath}` };
}

/// The `origin` remote URL for a repository, or null when there isn't one.
///
/// Used to turn an Overcli workspace into checkout steps: the app reaches its
/// members through absolute local paths, which mean nothing on a CI runner, so
/// the remote is the only part of a member project that travels.
export function originRemote(cwd: string): string | null {
  try {
    const out = spawnSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf-8',
      timeout: 5000,
    });
    if (out.status !== 0) return null;
    const url = out.stdout.trim();
    return url || null;
  } catch {
    return null;
  }
}

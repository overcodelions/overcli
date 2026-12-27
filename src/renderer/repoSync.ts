// The pure half of repo sync: what each checkout's state means for the Sync
// button, and which checkouts an agent is working in right now.

import type { Project, RepoSyncStatus, UUID, Workspace } from '@shared/types';
import type { FlowRun } from '@shared/flows/schema';
import { isPathAtOrUnder, isSamePath } from '@shared/pathScope';

export type SyncVerdict =
  | { kind: 'ready'; label: string }
  | { kind: 'current'; label: string }
  /// `why` is set when it is behind but held back.
  | { kind: 'skipped'; label: string; why?: string };

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/// Can this checkout be fast-forwarded, and if not, why not.
export function syncVerdict(s: RepoSyncStatus, inUse: boolean): SyncVerdict {
  if (!s.branch) return { kind: 'skipped', label: 'not on a branch' };
  if (!s.upstream) return { kind: 'skipped', label: 'no upstream' };
  if (s.behind === 0) {
    return { kind: 'current', label: s.ahead > 0 ? `${s.ahead} to push` : 'up to date' };
  }
  const behind = `${s.behind} behind`;
  const held = (why: string): SyncVerdict => ({ kind: 'skipped', label: `${behind}, ${why}`, why });
  if (inUse) return held('agent running');
  if (s.changed > 0) return held(`${count(s.changed, 'file')} edited`);
  if (s.ahead > 0) return held(`${s.ahead} ahead`);
  return { kind: 'ready', label: behind };
}

/// Set when a checkout is off its default branch: `why` says what keeps it
/// from being switched back, if anything does.
export function awayFrom(s: RepoSyncStatus, inUse: boolean): { to: string; why?: string } | null {
  if (!s.defaultBranch || !s.branch || s.branch === s.defaultBranch) return null;
  const why = inUse ? 'agent running' : s.changed > 0 ? `${count(s.changed, 'file')} edited` : undefined;
  return { to: s.defaultBranch, ...(why ? { why } : {}) };
}

/// Folders whose own checkout has a turn or a flow run going in it. Work in a
/// worktree doesn't count: moving the main checkout can't disturb it. A
/// workspace chat counts for every member, since it reaches them by symlink.
export function occupiedFolders(input: {
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  liveRuns: readonly FlowRun[];
  isRunning: (conversationId: UUID) => boolean;
}): string[] {
  const out = new Set<string>();
  const addMembers = (w: Workspace) => {
    for (const p of input.projects) if (w.projectIds.includes(p.id)) out.add(p.path);
  };
  for (const p of input.projects) {
    if (p.conversations.some((c) => !c.worktreePath && input.isRunning(c.id))) out.add(p.path);
  }
  for (const w of input.workspaces) {
    const inPlace = (w.conversations ?? []).some(
      (c) =>
        !c.worktreePath &&
        !c.workspaceAgentMemberIds?.length &&
        !c.adoptedWorkspaceWorktrees?.length &&
        input.isRunning(c.id),
    );
    if (inPlace) addMembers(w);
  }
  for (const run of input.liveRuns) {
    if (run.worktreePath || run.workspaceWorktrees?.length) continue;
    const w = input.workspaces.find((x) => isSamePath(x.rootPath, run.projectPath));
    if (w) addMembers(w);
    else out.add(run.projectPath);
  }
  return [...out];
}

/// Two projects can be folders of one repo, so "in use" is asked of the whole
/// checkout and not just of the folder that was added.
export function isInUse(path: string, status: RepoSyncStatus, occupied: readonly string[]): boolean {
  return occupied.some((o) => isSamePath(o, path) || (!!status.root && isPathAtOrUnder(o, status.root)));
}

/// One repo, reduced to what the summary needs.
export interface SyncSummaryRow {
  behind: number;
  verdict: SyncVerdict | null;
  syncing: boolean;
  switching?: boolean;
  /// Off its default branch, where "current" doesn't mean the latest code.
  away?: boolean;
  moved: number;
  unreachable: boolean;
  /// Not fetched yet since launch, so "nothing behind" is only a memory.
  pending?: boolean;
}

/// A group of repos in a few words: the state that matters most.
export function syncSummary(rows: readonly SyncSummaryRow[]): string {
  const total = rows.length;
  const switching = rows.filter((r) => r.switching).length;
  if (switching) return `Switching ${count(switching, 'repo')}`;
  const syncing = rows.filter((r) => r.syncing).length;
  if (syncing) return `Syncing ${count(syncing, 'repo')}`;
  const behind = rows.filter((r) => r.behind > 0);
  if (behind.length) return total === 1 ? `${count(behind[0].behind, 'commit')} behind` : `${count(behind.length, 'repo')} behind`;
  const pending = rows.filter((r) => r.pending || !r.verdict).length;
  if (pending) return `Checking ${count(pending, 'repo')}`;
  const unreachable = rows.filter((r) => r.unreachable).length;
  if (unreachable) return `Couldn't check ${count(unreachable, 'repo')}`;
  const moved = rows.reduce((n, r) => n + r.moved, 0);
  if (moved) return `${count(moved, 'commit')} pulled`;
  const now = rows.some((r) => r.verdict?.kind === 'skipped') ? 'Nothing to pull' : `${count(total, 'repo')} current`;
  const away = rows.filter((r) => r.away).length;
  return away && total > 1 ? `${now}, ${away} on other branches` : now;
}

/// The question a held-back repo raises, ready to send to an agent in it.
export function askAbout(name: string, s: RepoSyncStatus): string {
  const facts = [
    s.changed > 0 ? `has ${count(s.changed, 'file')} edited` : '',
    s.ahead > 0 ? `has ${count(s.ahead, 'commit')} not pushed` : '',
    s.behind > 0 ? `is ${count(s.behind, 'commit')} behind ${s.upstream}` : '',
  ].filter(Boolean);
  const what = facts.length > 1 ? `${facts.slice(0, -1).join(', ')} and ${facts[facts.length - 1]}` : facts[0];
  const then = s.changed > 0 ? 'Show me what the edits are and help me decide whether to commit, stash or drop them.' : 'Help me bring it up to date without losing my commits.';
  return `${name} is on ${s.branch}, ${what}. ${then} Don't change anything until I say so.`;
}

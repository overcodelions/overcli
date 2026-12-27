import { describe, expect, it } from 'vitest';
import type { Project, RepoSyncStatus, Workspace } from '@shared/types';
import type { FlowRun } from '@shared/flows/schema';
import { awayFrom, isInUse, occupiedFolders, syncSummary, syncVerdict, type SyncSummaryRow } from './repoSync';

const status = (over: Partial<RepoSyncStatus> = {}): RepoSyncStatus => ({
  isRepo: true, root: '/src/api', branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, changed: 0, ...over,
});

describe('syncVerdict', () => {
  it('offers only a clean checkout that is strictly behind', () => {
    expect(syncVerdict(status({ behind: 4 }), false)).toEqual({ kind: 'ready', label: '4 behind' });
    expect(syncVerdict(status({ behind: 4 }), true).kind).toBe('skipped');
    expect(syncVerdict(status({ behind: 4, changed: 1 }), false)).toEqual({ kind: 'skipped', label: '4 behind, 1 file edited', why: '1 file edited' });
    expect(syncVerdict(status({ behind: 4, ahead: 2 }), false).kind).toBe('skipped');
    expect(syncVerdict(status({ upstream: null }), false).kind).toBe('skipped');
    expect(syncVerdict(status({ branch: '' }), false).kind).toBe('skipped');
  });
  it('calls a checkout with nothing to pull current, whatever else is going on in it', () => {
    expect(syncVerdict(status({ changed: 3 }), true)).toEqual({ kind: 'current', label: 'up to date' });
    expect(syncVerdict(status({ ahead: 2 }), false)).toEqual({ kind: 'current', label: '2 to push' });
  });
});

describe('awayFrom', () => {
  it('offers the default branch only to a checkout that is off it and free to move', () => {
    const off = status({ branch: 'feat/x', defaultBranch: 'main' });
    expect(awayFrom(off, false)).toEqual({ to: 'main' });
    expect(awayFrom(off, true)).toEqual({ to: 'main', why: 'agent running' });
    expect(awayFrom({ ...off, changed: 2 }, false)).toEqual({ to: 'main', why: '2 files edited' });
    expect(awayFrom(status({ defaultBranch: 'main' }), false)).toBeNull();
    expect(awayFrom(status({ branch: 'feat/x' }), false)).toBeNull();
    expect(awayFrom({ ...off, branch: '' }, false)).toBeNull();
  });
});

describe('syncSummary', () => {
  const row = (over: Partial<SyncSummaryRow> = {}): SyncSummaryRow => ({
    behind: 0, verdict: { kind: 'current', label: '' }, syncing: false, moved: 0, unreachable: false, ...over,
  });
  it('leads with what is behind', () => {
    expect(syncSummary([row({ behind: 2 }), row({ behind: 4 }), row()])).toBe('2 repos behind');
    expect(syncSummary([row({ behind: 1 })])).toBe('1 commit behind');
    expect(syncSummary([row({ behind: 2, pending: true }), row()])).toBe('1 repo behind');
  });
  it('never claims current for a repo it has not checked or could not reach', () => {
    expect(syncSummary([row({ verdict: null }), row({ verdict: null })])).toBe('Checking 2 repos');
    expect(syncSummary([row({ pending: true }), row()])).toBe('Checking 1 repo');
    expect(syncSummary([row({ unreachable: true }), row()])).toBe("Couldn't check 1 repo");
    expect(syncSummary([row({ verdict: { kind: 'skipped', label: 'no upstream' } }), row()])).toBe('Nothing to pull');
    expect(syncSummary([row(), row()])).toBe('2 repos current');
    expect(syncSummary([row({ away: true }), row()])).toBe('2 repos current, 1 on other branches');
    expect(syncSummary([row({ away: true, switching: true, syncing: true }), row()])).toBe('Switching 1 repo');
  });
  it('says how a sync is going and how it went', () => {
    expect(syncSummary([row({ behind: 4, syncing: true }), row()])).toBe('Syncing 1 repo');
    expect(syncSummary([row({ moved: 4 }), row()])).toBe('4 commits pulled');
  });
});

describe('occupiedFolders', () => {
  const project = (id: string, conversations: object[] = []) => ({ id, name: id, path: `/src/${id}`, conversations }) as unknown as Project;
  const workspace = (conversations: object[] = []) =>
    ({ id: 'w', name: 'w', rootPath: '/ws/w', projectIds: ['api', 'web'], conversations }) as unknown as Workspace;
  const find = (projects: Project[], workspaces: Workspace[], liveRuns: object[] = []) =>
    occupiedFolders({ projects, workspaces, liveRuns: liveRuns as FlowRun[], isRunning: (id) => id === 'live' }).sort();

  it('counts a running chat in the checkout, not an idle one or one in a worktree', () => {
    expect(find([project('api', [{ id: 'live' }]), project('web', [{ id: 'idle' }])], [])).toEqual(['/src/api']);
    expect(find([project('api', [{ id: 'live', worktreePath: '/wt/api' }])], [])).toEqual([]);
  });
  it('counts every member of a workspace with a chat or an in-place run', () => {
    const projects = [project('api'), project('web'), project('other')];
    expect(find(projects, [workspace([{ id: 'live' }])])).toEqual(['/src/api', '/src/web']);
    expect(find(projects, [workspace([{ id: 'live', workspaceAgentMemberIds: ['m'] }])])).toEqual([]);
    expect(find(projects, [workspace()], [{ projectPath: '/ws/w' }])).toEqual(['/src/api', '/src/web']);
    expect(find(projects, [workspace()], [{ projectPath: '/wt/x', worktreePath: '/wt/x' }])).toEqual([]);
  });
  it('is asked of the whole repo when two projects share one', () => {
    expect(isInUse('/src/api', status({ root: '/src' }), ['/src/web'])).toBe(true);
    expect(isInUse('/src/api', status(), ['/src/web'])).toBe(false);
  });
});

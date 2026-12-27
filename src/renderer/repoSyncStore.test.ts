import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoSyncStatus } from '@shared/types';
import { useRepoSyncStore } from './repoSyncStore';

const API = '/src/api';
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('repo sync store', () => {
  let behind: number;
  let landFetch: () => void;
  let branch: string;
  let changed: number;
  let moves: string[];
  const entry = () => useRepoSyncStore.getState().repos[API];

  beforeEach(() => {
    behind = 4;
    branch = 'main';
    changed = 0;
    moves = [];
    useRepoSyncStore.setState({ repos: {} });
    const status = (): RepoSyncStatus => ({
      isRepo: true, root: API, branch, defaultBranch: 'main', upstream: 'origin/main', ahead: 0, behind, changed,
    });
    const invoke = async (channel: string, args: { fetch?: boolean }) => {
      if (channel !== 'git:repoSyncStatus') moves.push(channel);
      if (channel === 'git:switchToDefault') {
        const from = branch;
        branch = 'main';
        behind = 0;
        return { ok: true, from, moved: 0 };
      }
      if (channel === 'git:stashAndMove') return { ok: false, error: 'nope' };
      if (channel === 'git:restoreFile') {
        changed = 0;
        return { ok: true };
      }
      if (channel === 'git:fastForwardRepo') {
        const moved = behind;
        behind = 0;
        return { ok: true, moved };
      }
      // A fetch that read the count before a sync could move it.
      const seen = status();
      if (args.fetch) await new Promise<void>((r) => { landFetch = r; });
      return seen;
    };
    vi.stubGlobal('window', { overcli: { invoke } });
  });

  it('shows what is already known while the fetch is still running', async () => {
    const done = useRepoSyncStore.getState().refresh([API]);
    await tick();
    expect(entry()).toMatchObject({ checking: true, status: { behind: 4 } });
    expect(entry().checkedAt).toBeUndefined();
    landFetch();
    await done;
    expect(entry().checking).toBe(false);
    expect(entry().fetchedAt).toBeTruthy();
  });

  it('syncs without waiting for a fetch, which then keeps the outcome', async () => {
    const done = useRepoSyncStore.getState().refresh([API]);
    await tick();
    await useRepoSyncStore.getState().sync([API]);
    expect(entry()).toMatchObject({ checking: true, syncing: false, status: { behind: 0 }, result: { ok: true, moved: 4 } });
    landFetch();
    await done;
    expect(entry()).toMatchObject({ checking: false, status: { behind: 0 }, result: { ok: true, moved: 4 } });
  });

  it('fetches a repo once when two places ask', async () => {
    const spy = vi.spyOn(window.overcli, 'invoke');
    const both = [useRepoSyncStore.getState().refresh([API]), useRepoSyncStore.getState().refresh([API])];
    await tick();
    landFetch();
    await Promise.all(both);
    expect(spy.mock.calls.filter(([, a]) => (a as { fetch?: boolean }).fetch)).toHaveLength(1);
  });

  const seed = async (paths: string[]) => {
    const done = useRepoSyncStore.getState().refresh(paths, { maxAgeMs: 0 });
    await tick();
    return done;
  };

  it('switches a repo back to its default branch and remembers the one it left', async () => {
    branch = 'feat/x';
    void seed([API]);
    await tick();
    await useRepoSyncStore.getState().switchToDefault([API]);
    expect(entry()).toMatchObject({ status: { branch: 'main' }, switched: { from: 'feat/x' }, syncing: false, switching: false });
  });

  it('leaves a repo with edits, or already on its default branch, where it is', async () => {
    void seed([API]);
    await tick();
    await useRepoSyncStore.getState().switchToDefault([API]);
    useRepoSyncStore.setState({ repos: { [API]: { status: { ...entry().status!, branch: 'feat/x', changed: 1 } } } });
    await useRepoSyncStore.getState().switchToDefault([API]);
    expect(moves).toEqual([]);
  });

  it('moves a repo once when two of its folders are projects', async () => {
    const other = `${API}/packages/ui`;
    void seed([API, other]);
    await tick();
    await useRepoSyncStore.getState().sync([API, other]);
    expect(moves).toEqual(['git:fastForwardRepo']);
    expect(useRepoSyncStore.getState().repos[other].status?.behind).toBe(0);
  });

  it('pulls under edits only when asked to, and says why a stash failed', async () => {
    changed = 1;
    void seed([API]);
    await tick();
    await useRepoSyncStore.getState().sync([API]);
    expect(moves).toEqual([]);
    await useRepoSyncStore.getState().stashAndMove(API, 'upstream');
    expect(entry()).toMatchObject({ editError: 'nope', syncing: false, status: { behind: 4 } });
    await useRepoSyncStore.getState().pullKeepingEdits(API);
    expect(entry()).toMatchObject({ editError: undefined, result: { ok: true, moved: 4 }, status: { behind: 0 } });
  });

  it('can sync a repo once its last edit is discarded', async () => {
    changed = 1;
    void seed([API]);
    await tick();
    await useRepoSyncStore.getState().discardEdit(API, 'a.txt');
    expect(entry().status?.changed).toBe(0);
    await useRepoSyncStore.getState().sync([API]);
    expect(moves).toEqual(['git:restoreFile', 'git:fastForwardRepo']);
  });
});

// Where each project's checkout stands against its upstream, kept fresh by a
// quiet background fetch. Read by the sidebar's count and the sync popover;
// a sync lives here, not in the popover, so closing that doesn't stop it.

import { useEffect } from 'react';
import { create } from 'zustand';
import type { RepoSyncStatus } from '@shared/types';
import { isEverydayProject } from '@shared/everydayProjects';
import { useStore } from './store';
import { useFlowsStore } from './flowsStore';
import { useRunnersStore } from './runnersStore';
import { runIsLive } from './components/flows/FlowRunSidebarRow';
import { awayFrom, isInUse, occupiedFolders, syncVerdict } from './repoSync';

export interface RepoSyncEntry {
  status?: RepoSyncStatus;
  /// When a fetch last succeeded here, and when one was last tried.
  fetchedAt?: number;
  checkedAt?: number;
  checking?: boolean;
  syncing?: boolean;
  /// Set along with `syncing` when it is also changing branch.
  switching?: boolean;
  /// The branch it was on before the last switch, and what stopped it.
  switched?: { from: string; error?: string };
  /// How the last sync went. Cleared by the next check.
  result?: { ok: true; moved: number } | { ok: false; error: string };
  /// Why the last thing done about its edits didn't work.
  editError?: string;
}

interface RepoSyncState {
  repos: Record<string, RepoSyncEntry>;
  /// Read each repo as it is now, then fetch the ones not checked within
  /// `maxAgeMs`.
  refresh(paths: readonly string[], opts?: { maxAgeMs?: number; background?: boolean }): Promise<void>;
  sync(paths: readonly string[]): Promise<void>;
  /// Put these on their default branch, then sync that.
  switchToDefault(paths: readonly string[]): Promise<void>;
  fetchAndSync(paths: readonly string[]): Promise<void>;
  /// For a repo its edits are holding back: pull underneath them, stash them
  /// and then move, drop one file's, or put stashed ones back.
  pullKeepingEdits(path: string): Promise<void>;
  stashAndMove(path: string, to: 'upstream' | 'default'): Promise<void>;
  discardEdit(path: string, file: string): Promise<void>;
  putBackEdits(path: string): Promise<void>;
}

/// How many repos at once. A fetch is nearly all waiting on the network, so
/// one you're watching runs wide; the background one stays out of the way.
/// Reading and fast-forwarding are local and take milliseconds.
const FETCH_AT_ONCE = 12;
const BACKGROUND_AT_ONCE = 4;
const LOCAL_AT_ONCE = 8;

async function eachRepo(paths: readonly string[], atOnce: number, work: (path: string) => Promise<void>): Promise<void> {
  const queue = [...paths];
  await Promise.all(
    Array.from({ length: Math.min(atOnce, queue.length) }, async () => {
      for (let p = queue.shift(); p !== undefined; p = queue.shift()) await work(p);
    }),
  );
}

export const useRepoSyncStore = create<RepoSyncState>((set, get) => {
  const patch = (path: string, next: Partial<RepoSyncEntry>) =>
    set((s) => ({ repos: { ...s.repos, [path]: { ...s.repos[path], ...next } } }));

  const ask = (path: string, fetch: boolean) => window.overcli.invoke('git:repoSyncStatus', { cwd: path, fetch });

  /// Fetches under way, so a second asker joins the one already running.
  const checks = new Map<string, Promise<void>>();
  /// Bumped by each sync, so a check that overlapped one can tell.
  const syncs = new Map<string, number>();

  const check = (path: string): Promise<void> => {
    const running = checks.get(path);
    if (running) return running;
    const started = (async () => {
      const before = syncs.get(path);
      patch(path, { checking: true });
      try {
        let status = await ask(path, true);
        const overlapped = syncs.get(path) !== before;
        // It may have been read before the sync moved the branch.
        if (overlapped) status = { ...(await ask(path, false)), fetchError: status.fetchError };
        const at = Date.now();
        patch(path, {
          status,
          checkedAt: at,
          ...(overlapped ? {} : { result: undefined, switched: undefined }),
          ...(status.isRepo && !status.fetchError ? { fetchedAt: at } : {}),
        });
      } catch {
        // Background work: the last known count stands.
      } finally {
        checks.delete(path);
        patch(path, { checking: false });
      }
    })();
    checks.set(path, started);
    return started;
  };

  /// What the repo already knows, without the network: milliseconds, so the
  /// counts are on screen while the fetches that may raise them run.
  const read = async (path: string) => {
    try {
      const status = await ask(path, false);
      const entry = get().repos[path];
      if (!entry?.syncing) patch(path, { status: { ...status, fetchError: entry?.status?.fetchError } });
    } catch {
      // The fetch that follows reads it again.
    }
  };

  /// One change to a checkout at a time, with what git says after it.
  const move = async (path: string, starting: Partial<RepoSyncEntry>, work: () => Promise<Partial<RepoSyncEntry>>) => {
    syncs.set(path, (syncs.get(path) ?? 0) + 1);
    patch(path, { syncing: true, result: undefined, switched: undefined, editError: undefined, ...starting });
    try {
      const outcome = await work();
      const status = await ask(path, false);
      patch(path, { ...outcome, status });
      // Another project in the same repo has moved with it.
      for (const [other, e] of Object.entries(get().repos)) {
        if (other !== path && e.status?.root && e.status.root === status.root) patch(other, { status });
      }
    } catch (err) {
      patch(path, { result: { ok: false, error: err instanceof Error ? err.message : String(err) } });
    } finally {
      patch(path, { syncing: false, switching: false });
    }
  };

  const syncOne = async (path: string) => {
    const entry = get().repos[path];
    // Asked again per repo: an agent may have started since the click. A
    // fetch still running is no reason to wait: this moves the branch to
    // what has already arrived.
    if (!entry?.status || entry.syncing) return;
    if (syncVerdict(entry.status, isInUse(path, entry.status, occupiedNow())).kind !== 'ready') return;
    await move(path, {}, async () => ({ result: await window.overcli.invoke('git:fastForwardRepo', { cwd: path }) }));
  };

  const switchOne = async (path: string) => {
    const entry = get().repos[path];
    if (!entry?.status || entry.syncing) return;
    const away = awayFrom(entry.status, isInUse(path, entry.status, occupiedNow()));
    if (!away || away.why) return;
    const from = entry.status.branch;
    await move(path, { switching: true }, async () => {
      const res = await window.overcli.invoke('git:switchToDefault', { cwd: path });
      return res.ok
        ? { switched: { from: res.from }, result: { ok: true, moved: res.moved } }
        : { switched: { from, error: res.error } };
    });
  };

  /// Nothing touches a checkout's edits while an agent may be making them.
  const free = (path: string) => {
    const entry = get().repos[path];
    return entry?.status && !entry.syncing && !isInUse(path, entry.status, occupiedNow()) ? entry.status : null;
  };

  /// Two projects can be folders of one repo; it only needs moving once.
  const oncePerRepo = (paths: readonly string[]) => {
    const seen = new Set<string>();
    return paths.filter((p) => {
      const root = get().repos[p]?.status?.root || p;
      return !seen.has(root) && !!seen.add(root);
    });
  };

  return {
    repos: {},
    refresh: async (paths, { maxAgeMs = 0, background = false } = {}) => {
      await eachRepo(paths, LOCAL_AT_ONCE, read);
      const due = paths.filter((p) => {
        const e = get().repos[p];
        return e?.status?.isRepo !== false && !(maxAgeMs && e?.checkedAt && Date.now() - e.checkedAt < maxAgeMs);
      });
      await eachRepo(due, background ? BACKGROUND_AT_ONCE : FETCH_AT_ONCE, check);
    },
    sync: (paths) => eachRepo(oncePerRepo(paths), LOCAL_AT_ONCE, syncOne),
    switchToDefault: (paths) => eachRepo(oncePerRepo(paths), LOCAL_AT_ONCE, switchOne),
    fetchAndSync: (paths) =>
      eachRepo(oncePerRepo(paths), FETCH_AT_ONCE, async (path) => {
        await check(path);
        await syncOne(path);
      }),
    pullKeepingEdits: async (path) => {
      if (!free(path)) return;
      await move(path, {}, async () => {
        const res = await window.overcli.invoke('git:fastForwardRepo', { cwd: path, keepEdits: true });
        return res.ok ? { result: res } : { editError: res.error };
      });
    },
    stashAndMove: async (path, to) => {
      if (!free(path)) return;
      await move(path, { switching: to === 'default' }, async () => {
        const res = await window.overcli.invoke('git:stashAndMove', { cwd: path, to });
        if (!res.ok) return { editError: res.error };
        return { result: { ok: true, moved: res.moved }, ...(to === 'default' ? { switched: { from: res.from } } : {}) };
      });
    },
    discardEdit: async (path, file) => {
      if (!free(path)) return;
      await move(path, {}, async () => {
        const res = await window.overcli.invoke('git:restoreFile', { cwd: path, path: `:(top,literal)${file}` });
        return res.ok ? {} : { editError: res.error };
      });
    },
    putBackEdits: async (path) => {
      const stash = free(path)?.setAside?.stash;
      if (!stash) return;
      await move(path, {}, async () => {
        const res = await window.overcli.invoke('git:putBackEdits', { cwd: path, stash });
        return res.ok ? {} : { editError: res.error };
      });
    },
  };
});

export function occupiedNow(): string[] {
  const { projects, workspaces } = useStore.getState();
  const runners = useRunnersStore.getState().runners;
  return occupiedFolders({
    projects,
    workspaces,
    liveRuns: Object.values(useFlowsStore.getState().runs).filter((r) => runIsLive(r, runners)),
    isRunning: (id) => !!runners[id]?.isRunning,
  });
}

const EVERY_MS = 5 * 60_000;
const FOCUS_GAP_MS = 2 * 60_000;
const FIRST_MS = 3_000;
/// Module-level, so hiding and showing the sidebar doesn't fetch again.
let lastRun = 0;
/// With many repos and a dead remote, a round can outlast the interval.
let underWay = false;

/// Fetch shortly after launch, every five minutes while the window is showing,
/// and on coming back to it when the last fetch is over two minutes old.
export function useRepoSyncPolling(): void {
  const loaded = useStore((s) => s.projects.length > 0);
  useEffect(() => {
    if (!loaded) return;
    const run = (gap: number) => {
      if (underWay || document.visibilityState !== 'visible' || Date.now() - lastRun < gap) return;
      lastRun = Date.now();
      const { projects, projectIsGitRepo } = useStore.getState();
      const known = useRepoSyncStore.getState().repos;
      const paths = projects
        .filter((p) => !isEverydayProject(p) && projectIsGitRepo[p.id] !== false && known[p.path]?.status?.isRepo !== false)
        .map((p) => p.path);
      underWay = true;
      void useRepoSyncStore
        .getState()
        .refresh([...new Set(paths)], { background: true })
        .finally(() => {
          underWay = false;
        });
    };
    const onReturn = () => run(FOCUS_GAP_MS);
    const first = window.setTimeout(onReturn, FIRST_MS);
    const every = window.setInterval(() => run(EVERY_MS - 1_000), EVERY_MS);
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [loaded]);
}
